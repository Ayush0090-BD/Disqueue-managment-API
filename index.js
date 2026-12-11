const express = require('express');
require('dotenv').config();
const { randomUUID } = require('crypto');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { createClient } = require('redis');
const authenticateToken = require('./middleware.js');
const { pool, initDB } = require('./db.js');

const app = express();
app.use(express.json());

const redisClient = createClient({ url: 'redis://localhost:6379' });
redisClient.on('error', (err) => console.log('Redis Client Error', err));

// --- AUTH ROUTES (Backed by Neon Postgres) ---

app.post('/register', async (req, res) => {
  const { username, password } = req.body;
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password.trim()) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  const cleanUsername = username.trim();

  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    const userId = randomUUID();

    await pool.query(
      'INSERT INTO users (id, username, password_hash) VALUES ($1, $2, $3)',
      [userId, cleanUsername, hashedPassword]
    );

    const token = jwt.sign({ id: userId, username: cleanUsername }, process.env.JWT_SECRET, { expiresIn: '1h' });
    res.status(201).json({ message: 'User registered successfully', token });
  } catch (error) {
    // Postgres error code 23505 = unique_violation (username already exists)
    if (error.code === '23505') {
      return res.status(409).json({ error: 'Username already exists' });
    }
    console.error('Error during registration:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.post('/login', async (req, res) => {
  const { username, password } = req.body;
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password.trim()) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  try {
    const { rows } = await pool.query(
      'SELECT id, username, password_hash FROM users WHERE username = $1',
      [username.trim()]
    );

    const userData = rows[0];
    if (!userData) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const validPassword = await bcrypt.compare(password, userData.password_hash);
    if (!validPassword) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const token = jwt.sign(
      { id: userData.id, username: userData.username },
      process.env.JWT_SECRET,
      { expiresIn: '1h' }
    );
    res.status(200).json({ message: 'Login successful', token });
  } catch (error) {
    console.error('Error during login:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

// --- JOB ROUTES (Neon Postgres + Redis Queue) ---

app.post('/jobs', authenticateToken, async (req, res) => {
  if (!req.body || typeof req.body.title !== 'string' || req.body.title.trim() === '') {
    return res.status(400).json({ error: 'Title is required' });
  }

  const jobData = {
    id: randomUUID(),
    title: req.body.title.trim(),
    status: 'queued',
    created_by: req.user?.username || null,
    created_at: new Date().toISOString(),
  };

  try {
    // 1. Persist in Neon Postgres
    await pool.query(
      `INSERT INTO jobs (id, title, status, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [jobData.id, jobData.title, jobData.status, jobData.created_by, jobData.created_at]
    );

    // 2. Cache in Redis & enqueue for worker
    await redisClient.hSet(`job:${jobData.id}`, {
      id: jobData.id,
      title: jobData.title,
      status: jobData.status,
      created_at: jobData.created_at,
    });
    await redisClient.rPush('jobs', JSON.stringify(jobData));

    res.status(202).json(jobData);
  } catch (error) {
    console.error('Error creating job:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

app.get('/jobs/:id', async (req, res) => {
  const { id } = req.params;
  if (!id) {
    return res.status(400).json({ error: 'Job ID is required' });
  }

  try {
    // 1. Fast lookup in Redis
    const cachedJob = await redisClient.hGetAll(`job:${id}`);
    if (Object.keys(cachedJob).length > 0) {
      return res.status(200).json(cachedJob);
    }

    // 2. Fallback lookup in Neon Postgres
    const { rows } = await pool.query('SELECT * FROM jobs WHERE id = $1', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Job not found' });
    }

    res.status(200).json(rows[0]);
  } catch (error) {
    console.error('Error retrieving job:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
});

async function startServer() {
  try {
    await initDB();
    await redisClient.connect();
    app.listen(3000, () => {
      console.log('API Server running on port 3000');
    });
  } catch (error) {
    console.error('Startup error:', error);
    process.exit(1);
  }
}

startServer();