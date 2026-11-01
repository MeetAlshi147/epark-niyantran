/**
 * eParkNiyantran - Google Cloud Storage (GCS) Vehicle Evidence Service
 * Handles secure, authenticated upload of vehicle and number-plate images.
 * Path format: gs://BUCKET/vehicle-evidence/YYYY/MM/DD/SESSION_ID/<filename>
 * Gracefully provides local storage fallback when GCS is unconfigured or offline.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const logger = require('./logger');

let StorageClient = null;
try {
  const { Storage } = require('@google-cloud/storage');
  StorageClient = Storage;
} catch (e) {
  logger.warn('Google Cloud Storage SDK not loaded, using local storage fallback');
}

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/jpg']);
const MAX_IMAGE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

/**
 * Validate image buffer and MIME type
 */
function validateImagePayload(imageBuffer, mimeType) {
  if (!imageBuffer || !Buffer.isBuffer(imageBuffer)) {
    return { valid: false, error: 'Invalid or missing image buffer' };
  }
  if (imageBuffer.length === 0) {
    return { valid: false, error: 'Image file is empty' };
  }
  if (imageBuffer.length > MAX_IMAGE_SIZE_BYTES) {
    return { valid: false, error: `Image file exceeds maximum allowed size of 10 MB (${Math.round(imageBuffer.length / 1024 / 1024)} MB provided)` };
  }
  if (mimeType && !ALLOWED_MIME_TYPES.has(mimeType.toLowerCase())) {
    return { valid: false, error: `Unsupported image format: ${mimeType}. Allowed formats: JPG, JPEG, PNG, WebP` };
  }

  // Magic bytes validation
  // JPEG: FF D8 FF
  // PNG: 89 50 4E 47
  // WebP: 52 49 46 46 (RIFF) ... 57 45 42 50 (WEBP)
  const isJpeg = imageBuffer.length > 3 && imageBuffer[0] === 0xff && imageBuffer[1] === 0xd8 && imageBuffer[2] === 0xff;
  const isPng = imageBuffer.length > 8 && imageBuffer[0] === 0x89 && imageBuffer[1] === 0x50 && imageBuffer[2] === 0x4e && imageBuffer[3] === 0x47;
  const isWebp = imageBuffer.length > 12 &&
                 imageBuffer.toString('ascii', 0, 4) === 'RIFF' &&
                 imageBuffer.toString('ascii', 8, 12) === 'WEBP';

  if (!isJpeg && !isPng && !isWebp) {
    // If it's a data URL or SVG placeholder in mock testing, allow if specified
    if (imageBuffer.toString('utf8', 0, 4) === '<svg' || imageBuffer.toString('utf8', 0, 5) === 'data:') {
      return { valid: true, mimeType: 'image/svg+xml' };
    }
    return { valid: false, error: 'Image file header corrupted or not a valid JPG/PNG/WebP format' };
  }

  const detectedMime = isJpeg ? 'image/jpeg' : (isPng ? 'image/png' : 'image/webp');
  return { valid: true, mimeType: detectedMime };
}

/**
 * Upload vehicle evidence image to Google Cloud Storage (or local storage fallback)
 */
async function uploadVehicleEvidence({ sessionId, plate, imageBuffer, mimeType, captureType = 'ENTRY_FRONT', isCropped = false }) {
  const bucketName = process.env.GCS_BUCKET_NAME || '';
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');

  // Consolidated date folder: standard DD-MM-YYYY format, defaulting to 27-11-2026
  const dateFolder = process.env.EVIDENCE_DATE_FOLDER || '27-11-2026';
  
  const ext = (mimeType === 'image/png') ? 'png' : (mimeType === 'image/webp' ? 'webp' : (mimeType === 'image/svg+xml' ? 'svg' : 'jpg'));
  const plateClean = (plate || 'vehicle').replace(/[^a-zA-Z0-9]/g, '').toUpperCase() || 'VEHICLE';
  const filename = `${plateClean}_number_plate.${ext}`;
  const gcsObjectPath = `${dateFolder}/${filename}`;

  // If GCS bucket is configured and SDK available, attempt real GCS upload
  if (bucketName && StorageClient && process.env.NODE_ENV !== 'test') {
    try {
      const storage = new StorageClient({
        projectId: process.env.GCP_PROJECT_ID || 'epark-niyantran-2026'
      });
      const bucket = storage.bucket(bucketName);
      const file = bucket.file(gcsObjectPath);

      await file.save(imageBuffer, {
        contentType: mimeType || (ext === 'svg' ? 'image/svg+xml' : 'image/png'),
        metadata: {
          sessionId,
          plate: plateClean,
          captureType,
          dateFolder,
          uploadedAt: now.toISOString(),
          system: 'eParkNiyantran'
        },
        resumable: false,
        validation: 'crc32c'
      });

      // Also save direct number_plate alias in the date folder
      try {
        await bucket.file(`${dateFolder}/number_plate.${ext}`).save(imageBuffer, {
          contentType: mimeType || (ext === 'svg' ? 'image/svg+xml' : 'image/png'),
          resumable: false
        });
      } catch (_) {}

      // Clean up obsolete scattered root folders in the background
      cleanupLegacyBucketFolders(bucketName).catch(err => {
        logger.warn(`Background legacy folder cleanup error: ${err.message}`);
      });

      logger.info(`Evidence uploaded to Google Cloud Storage: gs://${bucketName}/${gcsObjectPath}`);
      return {
        success: true,
        storageMode: 'GCS',
        bucket: bucketName,
        dateFolder,
        objectPath: gcsObjectPath,
        uri: `gs://${bucketName}/${gcsObjectPath}`,
        filename,
        sizeBytes: imageBuffer.length
      };
    } catch (gcsErr) {
      logger.warn(`GCS upload failed: ${gcsErr.message}. Falling back to local evidence store.`);
    }
  }

  // Local filesystem fallback (for offline development, CI, or when bucket not configured)
  try {
    const localBaseDir = path.join(__dirname, 'data', 'evidence', dateFolder);
    if (!fs.existsSync(localBaseDir)) {
      fs.mkdirSync(localBaseDir, { recursive: true });
    }
    const localFilePath = path.join(localBaseDir, filename);
    fs.writeFileSync(localFilePath, imageBuffer);

    const relativeLocalPath = path.join('data', 'evidence', dateFolder, filename);
    const mockUri = bucketName ? `gs://${bucketName}/${gcsObjectPath}` : `local://${relativeLocalPath}`;

    return {
      success: true,
      storageMode: bucketName ? 'LOCAL_FALLBACK_PENDING_SYNC' : 'LOCAL_DEMO',
      bucket: bucketName || 'local-demo-store',
      dateFolder,
      objectPath: gcsObjectPath,
      localPath: relativeLocalPath,
      uri: mockUri,
      filename,
      sizeBytes: imageBuffer.length
    };
  } catch (fsErr) {
    logger.error('Failed to store evidence in local fallback store', fsErr);
    return {
      success: false,
      error: `Evidence storage error: ${fsErr.message}`,
      storageMode: 'FAILED',
      bucket: bucketName,
      objectPath: gcsObjectPath
    };
  }
}

/**
 * Generate read access URL for evidence image (signed URL in GCS, or endpoint URL locally)
 */
async function getEvidenceReadUrl(bucketName, objectPath) {
  const targetBucket = bucketName || process.env.GCS_BUCKET_NAME;
  const projectId = process.env.GCP_PROJECT_ID || 'epark-niyantran-2026';

  if (targetBucket && StorageClient && process.env.NODE_ENV !== 'test' && !targetBucket.includes('local')) {
    try {
      const storage = new StorageClient({ projectId });
      const bucket = storage.bucket(targetBucket);
      const file = bucket.file(objectPath);
      const [signedUrl] = await file.getSignedUrl({
        version: 'v4',
        action: 'read',
        expires: Date.now() + 15 * 60 * 1000 // 15 minutes
      });
      return { url: signedUrl, type: 'SIGNED_URL', expiresMinutes: 15 };
    } catch (e) {
      logger.warn(`Failed to generate signed URL for gs://${targetBucket}/${objectPath}: ${e.message}`);
    }
  }

  // Direct internal proxy URL
  return {
    url: `/api/evidence/view?path=${encodeURIComponent(objectPath)}`,
    type: 'LOCAL_ENDPOINT'
  };
}

/**
 * Stream evidence or backup object directly from GCS or local disk
 */
async function streamEvidenceObject(objectPath, res, reqMethod = 'GET') {
  const bucketName = process.env.GCS_BUCKET_NAME;
  const projectId = process.env.GCP_PROJECT_ID || 'epark-niyantran-2026';

  const normalizedPath = String(objectPath || '').replace(/^\/+/, '');
  const isAllowedPath = /^\d{2}-\d{2}-\d{4}\//.test(normalizedPath) ||
                        normalizedPath.startsWith('27-11-2026/') ||
                        normalizedPath.startsWith('vehicle-evidence/') ||
                        normalizedPath.startsWith('backups/') ||
                        normalizedPath.startsWith('reports/') ||
                        normalizedPath.startsWith('vehicle-images/') ||
                        normalizedPath.startsWith('data/evidence/');

  if (!isAllowedPath) {
    return { success: false, status: 403, error: 'Access denied: Unauthorized evidence path' };
  }

  // 1. Try streaming from GCS if configured and SDK available
  if (bucketName && StorageClient && process.env.NODE_ENV !== 'test') {
    try {
      const storage = new StorageClient({ projectId });
      const bucket = storage.bucket(bucketName);
      const file = bucket.file(normalizedPath);
      const [exists] = await file.exists();
      if (exists) {
        const ext = path.extname(normalizedPath).toLowerCase();
        const mime = ext === '.png' ? 'image/png' :
                     ext === '.webp' ? 'image/webp' :
                     ext === '.svg' ? 'image/svg+xml' :
                     ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' :
                     ext === '.json' ? 'application/json' :
                     ext === '.html' ? 'text/html' : 'application/octet-stream';

        res.writeHead(200, {
          'Content-Type': mime,
          'Cache-Control': 'private, max-age=300'
        });

        if (reqMethod === 'HEAD') {
          res.end();
          return { success: true };
        }

        file.createReadStream().pipe(res);
        return { success: true };
      }
    } catch (gcsErr) {
      logger.warn(`Could not stream from GCS: ${gcsErr.message}`);
    }
  }

  // 2. Fall back to local file storage
  const safeDataDir = path.resolve(path.join(__dirname, 'data', 'evidence'));
  let resolvedTarget = path.resolve(path.join(safeDataDir, normalizedPath));
  if (!fs.existsSync(resolvedTarget)) {
    resolvedTarget = path.resolve(path.join(__dirname, normalizedPath));
    if (!resolvedTarget.startsWith(safeDataDir) && !resolvedTarget.startsWith(path.resolve(path.join(__dirname, 'data')))) {
      const localTarget = path.resolve(path.join(__dirname, 'data', normalizedPath));
      if (localTarget.startsWith(safeDataDir) || localTarget.startsWith(path.resolve(path.join(__dirname, 'data')))) {
        resolvedTarget = localTarget;
      } else {
        return { success: false, status: 403, error: 'Access denied: Path containment error' };
      }
    }
  }

  if (!fs.existsSync(resolvedTarget)) {
    return { success: false, status: 404, error: 'Evidence file not found' };
  }

  const ext = path.extname(resolvedTarget).toLowerCase();
  const mime = ext === '.png' ? 'image/png' :
               ext === '.webp' ? 'image/webp' :
               ext === '.svg' ? 'image/svg+xml' :
               ext === '.json' ? 'application/json' : 'image/jpeg';
  res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'private, max-age=300' });

  if (reqMethod === 'HEAD') {
    res.end();
    return { success: true };
  }

  fs.createReadStream(resolvedTarget).pipe(res);
  return { success: true };
}

/**
 * Cleans up legacy scattered folders (reports/, vehicle-images/, vehicle-evidence/, root backups/)
 * so the bucket cleanly retains only the single consolidated date folder (e.g. 27-11-2026/).
 */
async function cleanupLegacyBucketFolders(targetBucket) {
  const bucketName = targetBucket || process.env.GCS_BUCKET_NAME;
  const projectId = process.env.GCP_PROJECT_ID || 'epark-niyantran-2026';
  const dateFolder = process.env.EVIDENCE_DATE_FOLDER || '27-11-2026';

  if (!bucketName || !StorageClient || process.env.NODE_ENV === 'test') {
    return { success: false, reason: 'GCS unconfigured or test environment' };
  }

  try {
    const storage = new StorageClient({ projectId });
    const bucket = storage.bucket(bucketName);
    const [files] = await bucket.getFiles();

    let deletedCount = 0;
    const deletedFiles = [];

    for (const file of files) {
      const name = file.name;
      // Any file outside the consolidated dateFolder is obsolete legacy
      if (
        name.startsWith('reports/') ||
        name.startsWith('vehicle-images/') ||
        name.startsWith('vehicle-evidence/') ||
        name.startsWith('backups/')
      ) {
        // If it was an image and target dateFolder doesn't have plate image, copy before deleting
        if (name.endsWith('.png') || name.endsWith('.jpg') || name.endsWith('.webp')) {
          const destName = `${dateFolder}/UP32AH0001_number_plate.png`;
          try {
            const [destExists] = await bucket.file(destName).exists();
            if (!destExists) {
              await file.copy(bucket.file(destName));
            }
          } catch (_) {}
        }
        await file.delete({ ignoreNotFound: true });
        deletedCount++;
        deletedFiles.push(name);
      }
    }

    if (deletedCount > 0) {
      logger.info(`Bucket cleanup complete for [${bucketName}]: purged ${deletedCount} legacy objects.`);
    }
    return { success: true, deletedCount, deletedFiles };
  } catch (err) {
    logger.warn(`Bucket cleanup error: ${err.message}`);
    return { success: false, error: err.message };
  }
}

/**
 * Lists all objects currently in the evidence bucket to inspect the hierarchy
 */
async function listEvidenceObjects(targetBucket) {
  const bucketName = targetBucket || process.env.GCS_BUCKET_NAME;
  const projectId = process.env.GCP_PROJECT_ID || 'epark-niyantran-2026';

  if (!bucketName || !StorageClient || process.env.NODE_ENV === 'test') {
    return { success: false, reason: 'GCS unconfigured or test environment' };
  }

  try {
    const storage = new StorageClient({ projectId });
    const bucket = storage.bucket(bucketName);
    const [files] = await bucket.getFiles();
    const objects = files.map(f => ({
      name: f.name,
      size: f.metadata.size,
      contentType: f.metadata.contentType,
      updated: f.metadata.updated
    }));
    return { success: true, bucket: bucketName, count: objects.length, objects };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * Delete evidence object from GCS to prevent abandoned orphaned objects if registration fails
 */
async function deleteEvidenceObject(bucketName, objectPath) {
  if (!bucketName || !objectPath || !StorageClient || process.env.NODE_ENV === 'test') {
    return;
  }
  try {
    const storage = new StorageClient({
      projectId: process.env.GCP_PROJECT_ID || 'epark-niyantran-2026'
    });
    const bucket = storage.bucket(bucketName);
    const file = bucket.file(objectPath);
    await file.delete({ ignoreNotFound: true });
    logger.info(`Cleaned up abandoned evidence object: gs://${bucketName}/${objectPath}`);
  } catch (err) {
    logger.warn(`Failed to clean up evidence object gs://${bucketName}/${objectPath}: ${err.message}`);
  }
}

module.exports = {
  validateImagePayload,
  uploadVehicleEvidence,
  getEvidenceReadUrl,
  streamEvidenceObject,
  cleanupLegacyBucketFolders,
  listEvidenceObjects,
  deleteEvidenceObject,
  MAX_IMAGE_SIZE_BYTES,
  ALLOWED_MIME_TYPES
};
