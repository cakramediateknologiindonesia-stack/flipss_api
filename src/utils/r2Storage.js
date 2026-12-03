const {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { v4: uuidv4 } = require('uuid');
const fsSync = require('fs');
const fs = require('fs/promises');
const path = require('path');

const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || '';
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || '';
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || '';
const R2_BUCKET_NAME = process.env.R2_BUCKET_NAME || 'flipss-media';
const R2_PUBLIC_URL = (process.env.R2_PUBLIC_URL || '').replace(/\/$/, '');

const UPLOADS_ROOT = path.resolve(__dirname, '../../uploads');

const isPlaceholder = (val) => !val || val.startsWith('your_') || val.includes('xxxxxxxxxxxxxxxx');

const isR2Configured = () =>
  Boolean(
    !isPlaceholder(R2_ACCOUNT_ID) &&
      !isPlaceholder(R2_ACCESS_KEY_ID) &&
      !isPlaceholder(R2_SECRET_ACCESS_KEY) &&
      R2_BUCKET_NAME
  );

let r2Client = null;

const getR2Client = () => {
  if (!isR2Configured()) {
    throw new Error(
      'Cloudflare R2 is not configured. Please set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_BUCKET_NAME in .env'
    );
  }
  if (!r2Client) {
    r2Client = new S3Client({
      region: 'auto',
      endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: R2_ACCESS_KEY_ID,
        secretAccessKey: R2_SECRET_ACCESS_KEY,
      },
    });
  }
  return r2Client;
};

/**
 * Upload a file buffer to Cloudflare R2
 * @param {object} params
 * @param {Buffer} params.buffer
 * @param {string} params.originalName
 * @param {string} params.mimeType
 * @param {string} [params.folder='media']
 */
const uploadToR2 = async ({ buffer, originalName, mimeType, folder = 'media' }) => {
  const client = getR2Client();
  const ext = path.extname(originalName || '') || '';
  const key = `${folder}/${uuidv4()}${ext}`;

  await client.send(
    new PutObjectCommand({
      Bucket: R2_BUCKET_NAME,
      Key: key,
      Body: buffer,
      ContentType: mimeType || 'application/octet-stream',
    })
  );

  const url = R2_PUBLIC_URL
    ? `${R2_PUBLIC_URL}/${key}`
    : `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${R2_BUCKET_NAME}/${key}`;

  return {
    key,
    bucket: R2_BUCKET_NAME,
    url,
    contentType: mimeType,
  };
};

/**
 * Generate a presigned PUT URL for direct client uploads (e.g. large videos) to Cloudflare R2
 */
const createPresignedUploadUrl = async ({ fileName, contentType, folder = 'videos', expiresIn = 3600 }) => {
  const client = getR2Client();
  const ext = path.extname(fileName || '') || '';
  const key = `${folder}/${uuidv4()}${ext}`;

  const command = new PutObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: key,
    ContentType: contentType || 'video/mp4',
  });

  const uploadUrl = await getSignedUrl(client, command, { expiresIn });
  const publicUrl = R2_PUBLIC_URL
    ? `${R2_PUBLIC_URL}/${key}`
    : `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${R2_BUCKET_NAME}/${key}`;

  return { key, uploadUrl, publicUrl, expiresIn };
};

/**
 * Generate a presigned GET URL for private streaming playback from Cloudflare R2
 */
const createPresignedStreamUrl = async ({ key, expiresIn = 7200 }) => {
  const client = getR2Client();
  const command = new GetObjectCommand({
    Bucket: R2_BUCKET_NAME,
    Key: key,
  });
  const streamUrl = await getSignedUrl(client, command, { expiresIn });
  return { key, streamUrl, expiresIn };
};

/**
 * Delete an object from Cloudflare R2
 */
const deleteFromR2 = async (key) => {
  const client = getR2Client();
  await client.send(
    new DeleteObjectCommand({
      Bucket: R2_BUCKET_NAME,
      Key: key,
    })
  );
  return { deleted: true, key };
};

/**
 * Sanitize a folder path segment so local uploads stay inside UPLOADS_ROOT
 */
const sanitizeFolder = (folder = 'media') =>
  String(folder)
    .replace(/[^a-zA-Z0-9/_-]/g, '')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.\./g, '') || 'media';

/**
 * Fallback: Save an uploaded file buffer to local disk (flips_api/uploads)
 * when Cloudflare R2 credentials are not configured.
 */
const uploadToLocal = async ({ buffer, originalName, mimeType, folder = 'media', baseUrl }) => {
  const safeFolder = sanitizeFolder(folder);
  const ext = path.extname(originalName || '') || '';
  const fileName = `${uuidv4()}${ext}`;
  const key = `${safeFolder}/${fileName}`;
  const targetDir = path.join(UPLOADS_ROOT, safeFolder);
  const targetPath = path.join(UPLOADS_ROOT, key);

  await fs.mkdir(targetDir, { recursive: true });
  await fs.writeFile(targetPath, buffer);

  const origin = (baseUrl || process.env.API_BASE_URL || 'http://localhost:5000').replace(/\/$/, '');

  return {
    key,
    bucket: 'local',
    url: `${origin}/uploads/${key}`,
    contentType: mimeType,
    size: buffer.length,
    storage: 'local',
  };
};

/**
 * Fallback: Delete a file from local disk (flips_api/uploads)
 */
const deleteFromLocal = async (key) => {
  const safeKey = String(key).replace(/\.\./g, '').replace(/^\/+/, '');
  const targetPath = path.resolve(UPLOADS_ROOT, safeKey);
  if (!targetPath.startsWith(UPLOADS_ROOT)) {
    throw new Error('Invalid object key');
  }
  await fs.unlink(targetPath).catch((err) => {
    if (err.code !== 'ENOENT') throw err;
  });
  return { deleted: true, key: safeKey, storage: 'local' };
};

const MULTIPART_CHUNK_SIZE = 10 * 1024 * 1024; // 10 MB (>= 5 MB S3/R2 minimum part size)
const MULTIPART_TMP_ROOT = path.join(UPLOADS_ROOT, '.multipart');

const sanitizeUploadId = (uploadId) => {
  const safe = String(uploadId || '').replace(/[^a-zA-Z0-9._~-]/g, '');
  if (!safe) throw new Error('Invalid uploadId');
  return safe;
};

/* ---------------- Multipart Upload (R2 & Local Fallback) ---------------- */

const initR2Multipart = async ({ fileName, contentType, folder = 'videos' }) => {
  const client = getR2Client();
  const safeFolder = sanitizeFolder(folder);
  const ext = path.extname(fileName || '') || '';
  const key = `${safeFolder}/${uuidv4()}${ext}`;

  const res = await client.send(
    new CreateMultipartUploadCommand({
      Bucket: R2_BUCKET_NAME,
      Key: key,
      ContentType: contentType || 'application/octet-stream',
    })
  );

  return {
    uploadId: res.UploadId,
    key,
    storage: 'r2',
    chunkSize: MULTIPART_CHUNK_SIZE,
  };
};

const uploadR2MultipartPart = async ({ uploadId, key, partNumber, buffer }) => {
  const client = getR2Client();
  const res = await client.send(
    new UploadPartCommand({
      Bucket: R2_BUCKET_NAME,
      Key: key,
      UploadId: uploadId,
      PartNumber: Number(partNumber),
      Body: buffer,
    })
  );
  return {
    partNumber: Number(partNumber),
    etag: res.ETag,
  };
};

const completeR2Multipart = async ({ uploadId, key, parts, contentType }) => {
  const client = getR2Client();
  const sortedParts = [...parts]
    .sort((a, b) => Number(a.partNumber) - Number(b.partNumber))
    .map((p) => ({ PartNumber: Number(p.partNumber), ETag: p.etag }));

  await client.send(
    new CompleteMultipartUploadCommand({
      Bucket: R2_BUCKET_NAME,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: sortedParts },
    })
  );

  const url = R2_PUBLIC_URL
    ? `${R2_PUBLIC_URL}/${key}`
    : `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${R2_BUCKET_NAME}/${key}`;

  return {
    key,
    bucket: R2_BUCKET_NAME,
    url,
    contentType,
    storage: 'r2',
  };
};

const abortR2Multipart = async ({ uploadId, key }) => {
  const client = getR2Client();
  await client.send(
    new AbortMultipartUploadCommand({
      Bucket: R2_BUCKET_NAME,
      Key: key,
      UploadId: uploadId,
    })
  );
  return { aborted: true, uploadId, key, storage: 'r2' };
};

const initLocalMultipart = async ({ fileName, contentType, folder = 'videos' }) => {
  const safeFolder = sanitizeFolder(folder);
  const ext = path.extname(fileName || '') || '';
  const key = `${safeFolder}/${uuidv4()}${ext}`;
  const uploadId = uuidv4();
  const tmpDir = path.join(MULTIPART_TMP_ROOT, uploadId);

  await fs.mkdir(tmpDir, { recursive: true });
  await fs.writeFile(
    path.join(tmpDir, 'meta.json'),
    JSON.stringify({ key, contentType: contentType || 'application/octet-stream' })
  );

  return {
    uploadId,
    key,
    storage: 'local',
    chunkSize: MULTIPART_CHUNK_SIZE,
  };
};

const saveLocalMultipartPart = async ({ uploadId, partNumber, buffer }) => {
  const safeId = sanitizeUploadId(uploadId);
  const num = Number(partNumber);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error('partNumber must be a positive integer');
  }
  const tmpDir = path.join(MULTIPART_TMP_ROOT, safeId);
  const partName = `part-${String(num).padStart(6, '0')}`;
  await fs.writeFile(path.join(tmpDir, partName), buffer);

  return {
    partNumber: num,
    etag: `local-${num}`,
  };
};

const pipeFileToStream = (srcPath, writeStream) =>
  new Promise((resolve, reject) => {
    const readStream = fsSync.createReadStream(srcPath);
    readStream.on('error', reject);
    readStream.on('end', resolve);
    readStream.pipe(writeStream, { end: false });
  });

const completeLocalMultipart = async ({ uploadId, key, parts, contentType, baseUrl }) => {
  const safeId = sanitizeUploadId(uploadId);
  const safeKey = String(key || '').replace(/\.\./g, '').replace(/^\/+/, '');
  const tmpDir = path.join(MULTIPART_TMP_ROOT, safeId);
  const targetPath = path.resolve(UPLOADS_ROOT, safeKey);

  if (!targetPath.startsWith(UPLOADS_ROOT)) {
    throw new Error('Invalid object key');
  }

  await fs.mkdir(path.dirname(targetPath), { recursive: true });

  const sortedParts = [...parts].sort((a, b) => Number(a.partNumber) - Number(b.partNumber));
  const writeStream = fsSync.createWriteStream(targetPath);

  try {
    for (const part of sortedParts) {
      const partName = `part-${String(Number(part.partNumber)).padStart(6, '0')}`;
      const partPath = path.join(tmpDir, partName);
      await pipeFileToStream(partPath, writeStream);
    }
    await new Promise((resolve, reject) => {
      writeStream.on('error', reject);
      writeStream.on('finish', resolve);
      writeStream.end();
    });
  } catch (err) {
    writeStream.destroy();
    throw err;
  }

  const stat = await fs.stat(targetPath);
  await fs.rm(tmpDir, { recursive: true, force: true });

  const origin = (baseUrl || process.env.API_BASE_URL || 'http://localhost:5000').replace(/\/$/, '');

  return {
    key: safeKey,
    bucket: 'local',
    url: `${origin}/uploads/${safeKey}`,
    contentType,
    size: stat.size,
    storage: 'local',
  };
};

const abortLocalMultipart = async ({ uploadId, key }) => {
  const safeId = sanitizeUploadId(uploadId);
  const tmpDir = path.join(MULTIPART_TMP_ROOT, safeId);
  await fs.rm(tmpDir, { recursive: true, force: true });
  return { aborted: true, uploadId: safeId, key, storage: 'local' };
};

module.exports = {
  UPLOADS_ROOT,
  MULTIPART_CHUNK_SIZE,
  isR2Configured,
  getR2Client,
  uploadToR2,
  uploadToLocal,
  createPresignedUploadUrl,
  createPresignedStreamUrl,
  deleteFromR2,
  deleteFromLocal,
  initR2Multipart,
  uploadR2MultipartPart,
  completeR2Multipart,
  abortR2Multipart,
  initLocalMultipart,
  saveLocalMultipartPart,
  completeLocalMultipart,
  abortLocalMultipart,
};
