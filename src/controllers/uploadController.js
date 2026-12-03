const {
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
  isR2Configured,
} = require('../utils/r2Storage');
const { sendSuccess, sendError } = require('../utils/response');

const uploadMedia = async (req, res) => {
  try {
    if (!req.file) {
      return sendError(res, 'No file uploaded. Use form-data field "file".', 400);
    }

    const folder = req.body.folder || 'posters';

    if (!isR2Configured()) {
      const baseUrl =
        process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`;
      const result = await uploadToLocal({
        buffer: req.file.buffer,
        originalName: req.file.originalname,
        mimeType: req.file.mimetype,
        folder,
        baseUrl,
      });
      return sendSuccess(res, result, 'File uploaded to local storage', 201);
    }

    const result = await uploadToR2({
      buffer: req.file.buffer,
      originalName: req.file.originalname,
      mimeType: req.file.mimetype,
      folder,
    });

    return sendSuccess(res, result, 'File uploaded to Cloudflare R2', 201);
  } catch (err) {
    return sendError(res, err.message || 'Upload failed', 500);
  }
};

const getPresignedUpload = async (req, res) => {
  try {
    const { fileName, contentType = 'video/mp4', folder = 'videos' } = req.body;
    if (!fileName) {
      return sendError(res, 'fileName is required', 400);
    }
    if (!isR2Configured()) {
      return sendError(
        res,
        'Cloudflare R2 credentials are not configured in .env',
        503
      );
    }

    const result = await createPresignedUploadUrl({ fileName, contentType, folder });
    return sendSuccess(res, result, 'Presigned R2 upload URL generated');
  } catch (err) {
    return sendError(res, err.message || 'Failed to generate upload URL', 500);
  }
};

const getPresignedStream = async (req, res) => {
  try {
    const { key } = req.query;
    if (!key) {
      return sendError(res, 'Query parameter "key" is required', 400);
    }
    if (!isR2Configured()) {
      return sendError(
        res,
        'Cloudflare R2 credentials are not configured in .env',
        503
      );
    }

    const result = await createPresignedStreamUrl({ key: String(key) });
    return sendSuccess(res, result, 'Presigned R2 stream URL generated');
  } catch (err) {
    return sendError(res, err.message || 'Failed to generate stream URL', 500);
  }
};

const deleteMedia = async (req, res) => {
  try {
    const { key } = req.body;
    if (!key) {
      return sendError(res, 'Object key is required', 400);
    }
    if (!isR2Configured()) {
      const result = await deleteFromLocal(key);
      return sendSuccess(res, result, 'Object deleted from local storage');
    }

    const result = await deleteFromR2(key);
    return sendSuccess(res, result, 'Object deleted from Cloudflare R2');
  } catch (err) {
    return sendError(res, err.message || 'Failed to delete object', 500);
  }
};

const initMultipartUpload = async (req, res) => {
  try {
    const { fileName, contentType = 'application/octet-stream', folder = 'videos' } = req.body;
    if (!fileName) {
      return sendError(res, 'fileName is required', 400);
    }

    const result = isR2Configured()
      ? await initR2Multipart({ fileName, contentType, folder })
      : await initLocalMultipart({ fileName, contentType, folder });

    return sendSuccess(res, result, 'Multipart upload initialized', 201);
  } catch (err) {
    return sendError(res, err.message || 'Failed to initialize multipart upload', 500);
  }
};

const uploadMultipartPart = async (req, res) => {
  try {
    const { uploadId, key, partNumber } = req.body;
    if (!req.file) {
      return sendError(res, 'No chunk uploaded. Use form-data field "chunk".', 400);
    }
    if (!uploadId || !key || !partNumber) {
      return sendError(res, 'uploadId, key, and partNumber are required', 400);
    }

    const result = isR2Configured()
      ? await uploadR2MultipartPart({
          uploadId,
          key,
          partNumber: Number(partNumber),
          buffer: req.file.buffer,
        })
      : await saveLocalMultipartPart({
          uploadId,
          partNumber: Number(partNumber),
          buffer: req.file.buffer,
        });

    return sendSuccess(res, result, 'Part uploaded');
  } catch (err) {
    return sendError(res, err.message || 'Failed to upload part', 500);
  }
};

const completeMultipartUpload = async (req, res) => {
  try {
    const { uploadId, key, parts, contentType = 'application/octet-stream' } = req.body;
    if (!uploadId || !key || !Array.isArray(parts) || parts.length === 0) {
      return sendError(res, 'uploadId, key, and non-empty parts array are required', 400);
    }

    if (isR2Configured()) {
      const result = await completeR2Multipart({ uploadId, key, parts, contentType });
      return sendSuccess(res, result, 'Multipart upload completed on Cloudflare R2', 201);
    }

    const baseUrl =
      process.env.API_BASE_URL || `${req.protocol}://${req.get('host')}`;
    const result = await completeLocalMultipart({
      uploadId,
      key,
      parts,
      contentType,
      baseUrl,
    });
    return sendSuccess(res, result, 'Multipart upload completed on local storage', 201);
  } catch (err) {
    return sendError(res, err.message || 'Failed to complete multipart upload', 500);
  }
};

const abortMultipartUpload = async (req, res) => {
  try {
    const { uploadId, key } = req.body;
    if (!uploadId || !key) {
      return sendError(res, 'uploadId and key are required', 400);
    }

    const result = isR2Configured()
      ? await abortR2Multipart({ uploadId, key })
      : await abortLocalMultipart({ uploadId, key });

    return sendSuccess(res, result, 'Multipart upload aborted');
  } catch (err) {
    return sendError(res, err.message || 'Failed to abort multipart upload', 500);
  }
};

module.exports = {
  uploadMedia,
  getPresignedUpload,
  getPresignedStream,
  deleteMedia,
  initMultipartUpload,
  uploadMultipartPart,
  completeMultipartUpload,
  abortMultipartUpload,
};
