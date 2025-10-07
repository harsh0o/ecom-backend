const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { S3Client, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { Pool } = require('pg');
require('dotenv').config();

const app = express();

app.use(cors());
app.use(express.json());

const pool = new Pool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
});

const s3Client = new S3Client({
    region: process.env.AWS_REGION,
    credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    },
});

const storage = multer.memoryStorage();
const upload = multer({
    storage: storage,
    limits: {
        fileSize: 1024 * 1024, // 1MB validation
    },
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/')) {
            cb(null, true);
        } else {
            cb(new Error('Only image files are allowed!'), false);
        }
    },
});

const initDB = async () => {
    const query = `
    CREATE TABLE IF NOT EXISTS images (
      id SERIAL PRIMARY KEY,
      title VARCHAR(255) NOT NULL,
      image_url TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `;
    try {
        await pool.query(query);
        console.log('Database table initialized');
    } catch (err) {
        console.error('Error initializing database:', err);
    }
};

initDB();

// this is multer via upload
app.post('/api/upload-multer', upload.array('images', 10), async (req, res) => {
    try {
        const { title } = req.body;

        if (!title) {
            return res.status(400).json({ error: 'Title is required' });
        }

        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ error: 'No images uploaded' });
        }

        const uploadedImages = [];

        for (const file of req.files) {
            const fileName = `${Date.now()}-${file.originalname}`;

            const uploadParams = {
                Bucket: process.env.AWS_S3_BUCKET,
                Key: fileName,
                Body: file.buffer,
                ContentType: file.mimetype,
            };

            await s3Client.send(new PutObjectCommand(uploadParams));

            const imageUrl = `https://${process.env.AWS_S3_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${fileName}`;

            const result = await pool.query(
                'INSERT INTO images (title, image_url) VALUES ($1, $2) RETURNING *',
                [title, imageUrl]
            );

            uploadedImages.push(result.rows[0]);
        }

        res.status(201).json({
            message: 'Images uploaded successfully',
            data: uploadedImages,
        });
    } catch (err) {
        console.error('Upload error:', err);
        res.status(500).json({ error: err.message });
    }
});

// this is presigned via upload
app.post('/api/presigned-url', async (req, res) => {
    try {
        const { fileName, fileType } = req.body;

        if (!fileName || !fileType) {
            return res.status(400).json({ error: 'fileName and fileType are required' });
        }

        if (!fileType.startsWith('image/')) {
            return res.status(400).json({ error: 'Only image files are allowed' });
        }

        const key = `${Date.now()}-${fileName}`;

        const command = new PutObjectCommand({
            Bucket: process.env.AWS_S3_BUCKET,
            Key: key,
            ContentType: fileType,
        });

        const presignedUrl = await getSignedUrl(s3Client, command, { expiresIn: 300 });
        const imageUrl = `https://${process.env.AWS_S3_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;

        res.json({
            presignedUrl,
            imageUrl,
            key,
        });
    } catch (err) {
        console.error('Presigned URL error:', err);
        res.status(500).json({ error: err.message });
    }
});

// metadata after presigned upload once we save
app.post('/api/save-image', async (req, res) => {
    try {
        const { title, imageUrl } = req.body;

        if (!title || !imageUrl) {
            return res.status(400).json({ error: 'Title and imageUrl are required' });
        }

        const result = await pool.query(
            'INSERT INTO images (title, image_url) VALUES ($1, $2) RETURNING *',
            [title, imageUrl]
        );

        res.status(201).json({
            message: 'Image saved successfully',
            data: result.rows[0],
        });
    } catch (err) {
        console.error('Save image error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Get all images
app.get('/api/images', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM images ORDER BY created_at DESC');
        res.json({ data: result.rows });
    } catch (err) {
        console.error('Get images error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Update image
app.put('/api/images/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { title } = req.body;

        if (!title) {
            return res.status(400).json({ error: 'Title is required' });
        }

        const result = await pool.query(
            'UPDATE images SET title = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 RETURNING *',
            [title, id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ error: 'Image not found' });
        }

        res.json({
            message: 'Image updated successfully',
            data: result.rows[0],
        });
    } catch (err) {
        console.error('Update image error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Delete image
app.delete('/api/images/:id', async (req, res) => {
    try {
        const { id } = req.params;

        const imageResult = await pool.query('SELECT * FROM images WHERE id = $1', [id]);

        if (imageResult.rows.length === 0) {
            return res.status(404).json({ error: 'Image not found' });
        }

        const imageUrl = imageResult.rows[0].image_url;
        const key = imageUrl.split('.com/')[1];

        const deleteParams = {
            Bucket: process.env.AWS_S3_BUCKET,
            Key: key,
        };

        await s3Client.send(new DeleteObjectCommand(deleteParams));

        await pool.query('DELETE FROM images WHERE id = $1', [id]);

        res.json({ message: 'Image deleted successfully' });
    } catch (err) {
        console.error('Delete image error:', err);
        res.status(500).json({ error: err.message });
    }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});