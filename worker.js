/**
 * EdgeStash - Cloudflare-based Cloud Drive
 * 
 * A complete cloud storage solution built on Cloudflare Worker, R2, and KV.
 * 
 * Environment Variables (set in Cloudflare Dashboard):
 * - ADMIN_PASSWORD: Administrator password for login
 * 
 * Bindings (set in Cloudflare Dashboard):
 * - R2_BUCKET: R2 bucket binding for file storage
 * - KV_STORE: KV namespace binding for metadata storage
 */

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

/**
 * Simple ZIP file creator for Cloudflare Workers
 * Note: This is a basic implementation with memory limitations
 */
class ZipCreator {
  constructor() {
    this.files = [];
    this.offset = 0;
  }

  async addFile(name, data) {
    const fileData = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    
    // File header
    const fileHeader = new Uint8Array(30);
    // Local file header signature
    new DataView(fileHeader.buffer).setUint32(0, 0x04034b50, true);
    // Version needed to extract
    new DataView(fileHeader.buffer).setUint16(4, 20, true);
    // General purpose bit flag
    new DataView(fileHeader.buffer).setUint16(6, 0, true);
    // Compression method (0 = store)
    new DataView(fileHeader.buffer).setUint16(8, 0, true);
    // Last mod file time
    new DataView(fileHeader.buffer).setUint16(10, 0, true);
    // Last mod file date
    new DataView(fileHeader.buffer).setUint16(12, 0, true);
    // CRC-32 (placeholder)
    new DataView(fileHeader.buffer).setUint32(14, 0, true);
    // Compressed size
    new DataView(fileHeader.buffer).setUint32(18, fileData.length, true);
    // Uncompressed size
    new DataView(fileHeader.buffer).setUint32(22, fileData.length, true);
    // File name length
    new DataView(fileHeader.buffer).setUint16(26, name.length, true);
    // Extra field length
    new DataView(fileHeader.buffer).setUint16(28, 0, true);

    // File name
    const fileNameBytes = new TextEncoder().encode(name);

    this.files.push({
      header: fileHeader,
      name: fileNameBytes,
      data: fileData,
      offset: this.offset
    });

    this.offset += fileHeader.length + fileNameBytes.length + fileData.length;
  }

  async addFileFromR2(env, key, pathInZip) {
    const object = await env.R2_BUCKET.get(key);
    if (object) {
      const data = await object.arrayBuffer();
      await this.addFile(pathInZip, new Uint8Array(data));
    }
  }

  async addFolderFromR2(env, folderPath, zipPathPrefix = '') {
    const listed = await env.R2_BUCKET.list({ prefix: folderPath, delimiter: '/' });

    // Add files
    if (listed.objects) {
      for (const obj of listed.objects) {
        if (!obj.key.endsWith('/.folder')) {
          const relativePath = obj.key.slice(folderPath.length);
          const pathInZip = zipPathPrefix + relativePath;
          await this.addFileFromR2(env, obj.key, pathInZip);
        }
      }
    }

    // Recursively add subfolders
    if (listed.delimitedPrefixes) {
      for (const subFolderPath of listed.delimitedPrefixes) {
        const subFolderName = subFolderPath.slice(folderPath.length, -1);
        await this.addFolderFromR2(env, subFolderPath, zipPathPrefix + subFolderName + '/');
      }
    }
  }

  async generate() {
    // Calculate total size
    let totalSize = this.offset;
    let centralDirectorySize = 0;

    // Calculate central directory size
    for (const file of this.files) {
      centralDirectorySize += 46 + file.name.length;
    }

    totalSize += centralDirectorySize + 22; // 22 for end of central directory

    // Create output buffer
    const output = new Uint8Array(totalSize);
    let position = 0;

    // Write local file headers and file data
    for (const file of this.files) {
      // Write file header
      output.set(file.header, position);
      position += file.header.length;

      // Write file name
      output.set(file.name, position);
      position += file.name.length;

      // Write file data
      output.set(file.data, position);
      position += file.data.length;
    }

    // Write central directory
    const centralDirectoryStart = position;

    for (const file of this.files) {
      // Central directory file header
      const cdHeader = new Uint8Array(46);
      // Central directory file header signature
      new DataView(cdHeader.buffer).setUint32(0, 0x02014b50, true);
      // Version made by
      new DataView(cdHeader.buffer).setUint16(4, 0x1400, true);
      // Version needed to extract
      new DataView(cdHeader.buffer).setUint16(6, 20, true);
      // General purpose bit flag
      new DataView(cdHeader.buffer).setUint16(8, 0, true);
      // Compression method
      new DataView(cdHeader.buffer).setUint16(10, 0, true);
      // Last mod file time
      new DataView(cdHeader.buffer).setUint16(12, 0, true);
      // Last mod file date
      new DataView(cdHeader.buffer).setUint16(14, 0, true);
      // CRC-32
      new DataView(cdHeader.buffer).setUint32(16, 0, true);
      // Compressed size
      new DataView(cdHeader.buffer).setUint32(20, file.data.length, true);
      // Uncompressed size
      new DataView(cdHeader.buffer).setUint32(24, file.data.length, true);
      // File name length
      new DataView(cdHeader.buffer).setUint16(28, file.name.length, true);
      // Extra field length
      new DataView(cdHeader.buffer).setUint16(30, 0, true);
      // File comment length
      new DataView(cdHeader.buffer).setUint16(32, 0, true);
      // Disk number start
      new DataView(cdHeader.buffer).setUint16(34, 0, true);
      // Internal file attributes
      new DataView(cdHeader.buffer).setUint16(36, 0, true);
      // External file attributes
      new DataView(cdHeader.buffer).setUint32(38, 0, true);
      // Relative offset of local file header
      new DataView(cdHeader.buffer).setUint32(42, file.offset, true);

      // Write central directory header
      output.set(cdHeader, position);
      position += cdHeader.length;

      // Write file name
      output.set(file.name, position);
      position += file.name.length;
    }

    // Write end of central directory
    const endOfCentralDirectory = new Uint8Array(22);
    // End of central directory signature
    new DataView(endOfCentralDirectory.buffer).setUint32(0, 0x06054b50, true);
    // Number of this disk
    new DataView(endOfCentralDirectory.buffer).setUint16(4, 0, true);
    // Number of the disk with the start of the central directory
    new DataView(endOfCentralDirectory.buffer).setUint16(6, 0, true);
    // Total number of entries in the central directory on this disk
    new DataView(endOfCentralDirectory.buffer).setUint16(8, this.files.length, true);
    // Total number of entries in the central directory
    new DataView(endOfCentralDirectory.buffer).setUint16(10, this.files.length, true);
    // Size of the central directory
    new DataView(endOfCentralDirectory.buffer).setUint32(12, centralDirectorySize, true);
    // Offset of start of central directory with respect to the starting disk number
    new DataView(endOfCentralDirectory.buffer).setUint32(16, centralDirectoryStart, true);
    // Comment length
    new DataView(endOfCentralDirectory.buffer).setUint16(20, 0, true);

    output.set(endOfCentralDirectory, position);

    return output;
  }
}

/**
 * Generate a random string for IDs and tokens
 */
function generateId(length = 16) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = '';
  const randomValues = new Uint8Array(length);
  crypto.getRandomValues(randomValues);
  for (let i = 0; i < length; i++) {
    result += chars[randomValues[i] % chars.length];
  }
  return result;
}

/**
 * Hash a password using SHA-256
 */
async function hashPassword(password) {
  const encoder = new TextEncoder();
  const data = encoder.encode(password);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Create a JWT token
 */
async function createJWT(payload, secret) {
  const header = { alg: 'HS256', typ: 'JWT' };
  const encodedHeader = btoa(JSON.stringify(header)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  const encodedPayload = btoa(JSON.stringify(payload)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  
  const signature = await crypto.subtle.sign(
      'HMAC',
      key,
      encoder.encode(encodedHeader + '.' + encodedPayload)
    );
    
    const encodedSignature = btoa(String.fromCharCode(...new Uint8Array(signature)))
      .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
    
    return encodedHeader + '.' + encodedPayload + '.' + encodedSignature;
}

/**
 * Verify a JWT token
 */
async function verifyJWT(token, secret) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    
    const [encodedHeader, encodedPayload, encodedSignature] = parts;
    
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    
    const signatureData = Uint8Array.from(atob(encodedSignature.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      signatureData,
      encoder.encode(encodedHeader + '.' + encodedPayload)
    );
    
    if (!valid) return null;
    
    const payload = JSON.parse(atob(encodedPayload.replace(/-/g, '+').replace(/_/g, '/')));
    
    // Check expiration
    if (payload.exp && Date.now() > payload.exp) return null;
    
    return payload;
  } catch (e) {
    return null;
  }
}

/**
 * Get expiration timestamp based on duration string
 */
function getExpirationTime(expiresIn) {
  const now = Date.now();
  switch (expiresIn) {
    case '1h': return now + 60 * 60 * 1000;
    case '1d': return now + 24 * 60 * 60 * 1000;
    case '1m': return now + 30 * 24 * 60 * 60 * 1000;
    case 'permanent': return null;
    default: return now + 24 * 60 * 60 * 1000;
  }
}

/**
 * Format file size for display
 */
function formatFileSize(bytes) {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

/**
 * Get MIME type from file extension
 */
function getMimeType(filename) {
  const ext = filename.split('.').pop().toLowerCase();
  const mimeTypes = {
    'html': 'text/html',
    'css': 'text/css',
    'js': 'application/javascript',
    'json': 'application/json',
    'png': 'image/png',
    'jpg': 'image/jpeg',
    'jpeg': 'image/jpeg',
    'gif': 'image/gif',
    'svg': 'image/svg+xml',
    'webp': 'image/webp',
    'ico': 'image/x-icon',
    'pdf': 'application/pdf',
    'zip': 'application/zip',
    'txt': 'text/plain',
    'md': 'text/markdown',
    'mp3': 'audio/mpeg',
    'mp4': 'video/mp4',
    'webm': 'video/webm',
    'doc': 'application/msword',
    'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'xls': 'application/vnd.ms-excel',
    'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'ppt': 'application/vnd.ms-powerpoint',
    'pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  };
  return mimeTypes[ext] || 'application/octet-stream';
}

/**
 * Check if file is previewable
 */
function getPreviewType(filename) {
  const ext = filename.split('.').pop().toLowerCase();
  
  // Image files
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'ico', 'bmp'].includes(ext)) {
    return 'image';
  }
  
  // PDF files
  if (ext === 'pdf') {
    return 'pdf';
  }
  
  // Text/code files
  if (['txt', 'md', 'json', 'js', 'ts', 'css', 'html', 'xml', 'yaml', 'yml', 'ini', 'conf', 'sh', 'bash', 'py', 'java', 'c', 'cpp', 'h', 'hpp', 'go', 'rs', 'sql', 'log'].includes(ext)) {
    return 'text';
  }
  
  // Word documents (use Mammoth.js)
  if (ext === 'docx') {
    return 'word';
  }
  
  // Video files
  if (['mp4', 'webm', 'ogg'].includes(ext)) {
    return 'video';
  }
  
  // Audio files
  if (['mp3', 'wav', 'ogg', 'flac', 'm4a'].includes(ext)) {
    return 'audio';
  }
  
  return null;
}

/**
 * Parse cookies from request
 */
function parseCookies(request) {
  const cookieHeader = request.headers.get('Cookie') || '';
  const cookies = {};
  cookieHeader.split(';').forEach(cookie => {
    const [name, value] = cookie.trim().split('=');
    if (name && value) {
      cookies[name] = decodeURIComponent(value);
    }
  });
  return cookies;
}

/**
 * Create JSON response
 */
function jsonResponse(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...headers
    }
  });
}

/**
 * Create HTML response
 */
function htmlResponse(html, status = 200, headers = {}) {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      ...headers
    }
  });
}

// ============================================================================
// AUTHENTICATION HANDLERS
// ============================================================================

async function handleLogin(request, env) {
  try {
    const body = await request.json();
    const { email, password, isAdmin } = body;
    
    if (isAdmin) {
      // Admin login
      if (password === env.ADMIN_PASSWORD) {
        const token = await createJWT(
          { role: 'admin', exp: Date.now() + 24 * 60 * 60 * 1000 },
          env.ADMIN_PASSWORD
        );
        return jsonResponse(
          { success: true, role: 'admin' },
          200,
          { 'Set-Cookie': 'token=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400' }
        );
      }
      return jsonResponse({ success: false, message: '管理员密码错误' }, 401);
    } else {
      // User login
      if (!email || !password) {
        return jsonResponse({ success: false, message: '请输入邮箱和密码' }, 400);
      }
      
      const userData = await env.KV_STORE.get('user:' + email);
      if (!userData) {
        return jsonResponse({ success: false, message: '用户不存在' }, 401);
      }
      
      const user = JSON.parse(userData);
      const passwordHash = await hashPassword(password);
      
      if (user.passwordHash !== passwordHash) {
        return jsonResponse({ success: false, message: '密码错误' }, 401);
      }
      
      const token = await createJWT(
        { email: user.email, role: 'user', exp: Date.now() + 24 * 60 * 60 * 1000 },
        env.ADMIN_PASSWORD
      );
      
      return jsonResponse(
        { success: true, role: 'user', email: user.email },
        200,
        { 'Set-Cookie': 'token=' + token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400' }
      );
    }
  } catch (e) {
    return jsonResponse({ success: false, message: '登录失败: ' + e.message }, 500);
  }
}

async function handleLogout() {
  return jsonResponse(
    { success: true },
    200,
    { 'Set-Cookie': 'token=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' }
  );
}

async function verifyAuth(request, env) {
  const cookies = parseCookies(request);
  const token = cookies.token;
  
  if (!token) return null;
  
  return await verifyJWT(token, env.ADMIN_PASSWORD);
}

async function requireAuth(request, env) {
  const auth = await verifyAuth(request, env);
  if (!auth) {
    return jsonResponse({ success: false, message: '未授权' }, 401);
  }
  return auth;
}

async function requireAdmin(request, env) {
  const auth = await verifyAuth(request, env);
  if (!auth || auth.role !== 'admin') {
    return jsonResponse({ success: false, message: '需要管理员权限' }, 403);
  }
  return auth;
}

// ============================================================================
// FILE MANAGEMENT HANDLERS
// ============================================================================

async function handleListFiles(request, env, path) {
  const auth = await requireAuth(request, env);
  if (auth instanceof Response) return auth;
  
  try {
    // Normalize path
    let prefix = path || '';
    if (prefix && !prefix.endsWith('/')) prefix += '/';
    if (prefix.startsWith('/')) prefix = prefix.slice(1);
    
    const listed = await env.R2_BUCKET.list({ prefix, delimiter: '/' });
    
    const files = [];
    const folders = [];
    
    // Process folders (common prefixes)
    if (listed.delimitedPrefixes) {
      for (const folderPath of listed.delimitedPrefixes) {
        const name = folderPath.slice(prefix.length, -1);
        if (name) {
          folders.push({ name, path: '/' + folderPath.slice(0, -1) });
        }
      }
    }
    
    // Process files
      if (listed.objects) {
        for (const obj of listed.objects) {
          const name = obj.key.slice(prefix.length);
          if (name && !name.includes('/') && !name.endsWith('.folder')) {
            const previewType = getPreviewType(name);
            files.push({
              name,
              path: '/' + obj.key,
              size: obj.size,
              sizeFormatted: formatFileSize(obj.size),
              lastModified: obj.uploaded.toISOString(),
              previewType
            });
          }
        }
      }
    
    return jsonResponse({ success: true, files, folders, currentPath: '/' + prefix.slice(0, -1) || '/' });
  } catch (e) {
    return jsonResponse({ success: false, message: '获取文件列表失败: ' + e.message }, 500);
  }
}

async function handleUploadFile(request, env, path) {
  const auth = await requireAuth(request, env);
  if (auth instanceof Response) return auth;
  
  try {
    const formData = await request.formData();
    const file = formData.get('file');
    
    if (!file) {
      return jsonResponse({ success: false, message: '没有上传文件' }, 400);
    }
    
    // Normalize path
    let filePath = path || '';
    if (filePath.startsWith('/')) filePath = filePath.slice(1);
    if (filePath && !filePath.endsWith('/')) filePath += '/';
    
    // Handle duplicate filenames
    let key = filePath + file.name;
    let counter = 1;
    
    // Check if file exists and generate new name if needed
    while (true) {
      const existing = await env.R2_BUCKET.head(key);
      if (!existing) {
        break; // File doesn't exist, use this key
      }
      
      // Generate new filename with counter
      const fileNameParts = file.name.split('.');
      const extension = fileNameParts.length > 1 ? '.' + fileNameParts.pop() : '';
      const baseName = fileNameParts.join('.');
      const newFileName = baseName + ' - ' + counter + extension;
      key = filePath + newFileName;
      counter++;
    }
    
    await env.R2_BUCKET.put(key, file.stream(), {
      httpMetadata: { contentType: file.type || getMimeType(file.name) }
    });
    
    return jsonResponse({ success: true, message: '文件上传成功', path: '/' + key });
  } catch (e) {
    return jsonResponse({ success: false, message: '文件上传失败: ' + e.message }, 500);
  }
}

async function handleDeleteFile(request, env, path) {
  const auth = await requireAuth(request, env);
  if (auth instanceof Response) return auth;
  
  try {
    let key = path || '';
    if (key.startsWith('/')) key = key.slice(1);
    
    // URL decode the key to handle spaces and special characters
    key = decodeURIComponent(key);
    
    // Check if it's a folder (has objects with this prefix)
    const listed = await env.R2_BUCKET.list({ prefix: key + '/', limit: 1 });
    
    if (listed.objects && listed.objects.length > 0) {
      // It's a folder, delete all contents recursively
      let cursor;
      do {
        const batch = await env.R2_BUCKET.list({ prefix: key + '/', cursor });
        if (batch.objects && batch.objects.length > 0) {
          await env.R2_BUCKET.delete(batch.objects.map(obj => obj.key));
        }
        cursor = batch.truncated ? batch.cursor : null;
      } while (cursor);
    }
    
    // Try to delete the file itself
    await env.R2_BUCKET.delete(key);
    
    return jsonResponse({ success: true, message: '删除成功' });
  } catch (e) {
    return jsonResponse({ success: false, message: '删除失败: ' + e.message }, 500);
  }
}

async function handleRenameFile(request, env, path) {
  const auth = await requireAuth(request, env);
  if (auth instanceof Response) return auth;
  
  try {
    const body = await request.json();
    const { newName } = body;
    
    if (!newName) {
      return jsonResponse({ success: false, message: '请提供新名称' }, 400);
    }
    
    let oldKey = path || '';
    if (oldKey.startsWith('/')) oldKey = oldKey.slice(1);
    
    const parentPath = oldKey.includes('/') ? oldKey.substring(0, oldKey.lastIndexOf('/') + 1) : '';
    const newKey = parentPath + newName;
    
    // Get the old file
    const oldObject = await env.R2_BUCKET.get(oldKey);
    if (!oldObject) {
      return jsonResponse({ success: false, message: '文件不存在' }, 404);
    }
    
    // Copy to new location
    await env.R2_BUCKET.put(newKey, oldObject.body, {
      httpMetadata: oldObject.httpMetadata
    });
    
    // Delete old file
    await env.R2_BUCKET.delete(oldKey);
    
    return jsonResponse({ success: true, message: '重命名成功', newPath: '/' + newKey });
  } catch (e) {
    return jsonResponse({ success: false, message: '重命名失败: ' + e.message }, 500);
  }
}

async function handleCreateFolder(request, env) {
  const auth = await requireAuth(request, env);
  if (auth instanceof Response) return auth;
  
  try {
    const body = await request.json();
    let { path: folderPath } = body;
    
    if (!folderPath) {
      return jsonResponse({ success: false, message: '请提供文件夹路径' }, 400);
    }
    
    if (folderPath.startsWith('/')) folderPath = folderPath.slice(1);
    if (!folderPath.endsWith('/')) folderPath += '/';
    
    // Create an empty placeholder file to represent the folder
    await env.R2_BUCKET.put(folderPath + '.folder', new Uint8Array(0));
    
    return jsonResponse({ success: true, message: '文件夹创建成功', path: '/' + folderPath.slice(0, -1) });
  } catch (e) {
    return jsonResponse({ success: false, message: '创建文件夹失败: ' + e.message }, 500);
  }
}

async function handleDownloadFile(request, env, path) {
  const auth = await verifyAuth(request, env);
  if (!auth) {
    return jsonResponse({ success: false, message: '未授权' }, 401);
  }
  
  try {
    let key = path || '';
    if (key.startsWith('/')) key = key.slice(1);
    
    // URL decode the key to handle spaces and special characters
    key = decodeURIComponent(key);
    
    // Check if it's a folder
    if (key.endsWith('/')) {
      // It's a folder - create ZIP file
      const zipCreator = new ZipCreator();
      await zipCreator.addFolderFromR2(env, key, key.split('/').filter(Boolean).pop() + '/');
      
      if (zipCreator.files.length === 0) {
        return jsonResponse({ success: false, message: '文件夹为空' }, 404);
      }
      
      // Generate ZIP file
      const zipData = await zipCreator.generate();
      
      // Set headers for download
      const folderName = key.split('/').filter(Boolean).pop() || 'folder';
      const headers = {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="' + encodeURIComponent(folderName) + '.zip"',
        'Content-Length': zipData.length.toString()
      };
      
      return new Response(zipData, {
        status: 200,
        headers
      });
    }
    
    // It's a single file
    const object = await env.R2_BUCKET.get(key);
    if (!object) {
      return jsonResponse({ success: false, message: '文件不存在' }, 404);
    }
    
    const filename = key.split('/').pop();
    const headers = {
      'Content-Type': object.httpMetadata?.contentType || getMimeType(filename),
      'Content-Disposition': 'attachment; filename="' + encodeURIComponent(filename) + '"',
      'Accept-Ranges': 'bytes',
      'Content-Length': object.size.toString()
    };
    
    return new Response(object.body, {
      status: 200,
      headers
    });
  } catch (e) {
    return jsonResponse({ success: false, message: '下载失败: ' + e.message }, 500);
  }
}

// Preview file handler - returns file content for inline viewing
async function handlePreviewFile(request, env, path) {
  const auth = await verifyAuth(request, env);
  if (!auth) {
    return jsonResponse({ success: false, message: '未授权' }, 401);
  }
  
  try {
    let key = path || '';
    if (key.startsWith('/')) key = key.slice(1);
    
    // URL decode the key to handle spaces and special characters
    key = decodeURIComponent(key);
    
    const object = await env.R2_BUCKET.get(key);
    if (!object) {
      return jsonResponse({ success: false, message: '文件不存在' }, 404);
    }
    
    const filename = key.split('/').pop();
    const contentType = object.httpMetadata?.contentType || getMimeType(filename);
    
    const headers = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': object.size,
      'Cache-Control': 'private, max-age=3600'
    };
    
    return new Response(object.body, {
      status: 200,
      headers
    });
  } catch (e) {
    return jsonResponse({ success: false, message: '预览失败: ' + e.message }, 500);
  }
}

// ============================================================================
// SHARE HANDLERS
// ============================================================================

async function handleCreateShare(request, env) {
  const auth = await requireAuth(request, env);
  if (auth instanceof Response) return auth;
  
  try {
    const body = await request.json();
    const { filePath, filePaths, password, expiresIn } = body;
    
    if (!filePath && !filePaths) {
      return jsonResponse({ success: false, message: '请提供文件路径或文件路径数组' }, 400);
    }
    
    const shareId = generateId(12);
    let shareData;
    
    if (filePaths && Array.isArray(filePaths)) {
      // Multiple files or folders share - create ZIP file
      const zipFileName = 'share-' + shareId + '.zip';
      const zipFilePath = 'shares/' + zipFileName;
      
      // For now, we'll create a share that references the original files
      // In a real implementation, we would create a ZIP file here
      const files = [];
      let totalSize = 0;
      
      for (const path of filePaths) {
        let key = path;
        if (key.startsWith('/')) key = key.slice(1);
        
        // URL decode the key to handle spaces and special characters
        key = decodeURIComponent(key);
        
        const object = await env.R2_BUCKET.head(key);
        if (object) {
          files.push({
            path: key,
            name: key.split('/').pop(),
            size: object.size
          });
          totalSize += object.size;
        }
      }
      
      if (files.length === 0) {
        return jsonResponse({ success: false, message: '没有找到有效的文件' }, 404);
      }
      
      shareData = {
        shareId,
        filePath: zipFilePath,
        fileName: zipFileName,
        fileSize: totalSize,
        passwordHash: password ? await hashPassword(password) : null,
        expiresAt: getExpirationTime(expiresIn || '1d'),
        viewCount: 0,
        downloadCount: 0,
        createdAt: Date.now(),
        type: 'multiple',
        originalFiles: files
      };
    } else {
      // Single file share
      let key = filePath;
      if (key.startsWith('/')) key = key.slice(1);
      
      // URL decode the key to handle spaces and special characters
      key = decodeURIComponent(key);
      
      // Check if it's a folder (ends with / or has .folder placeholder)
      const isFolder = key.endsWith('/') || await env.R2_BUCKET.head(key + '/.folder');
      
      if (isFolder) {
        // Folder share - create ZIP file
        const zipFileName = 'folder-' + shareId + '.zip';
        const zipFilePath = 'shares/' + zipFileName;
        
        // For now, we'll create a share that references the folder
        // In a real implementation, we would create a ZIP file here
        const folderName = key.split('/').pop() || '根目录';
        
        shareData = {
        shareId,
        filePath: zipFilePath,
        fileName: zipFileName,
        fileSize: 0, // We would calculate this in a real implementation
        passwordHash: password ? await hashPassword(password) : null,
        expiresAt: getExpirationTime(expiresIn || '1d'),
        viewCount: 0,
        downloadCount: 0,
        createdAt: Date.now(),
        type: 'folder',
        originalFolder: {
          path: key,
          name: folderName
        }
      };
      } else {
        // Single file share
        const object = await env.R2_BUCKET.head(key);
        if (!object) {
          return jsonResponse({ success: false, message: '文件不存在' }, 404);
        }
        
        shareData = {
          shareId,
          filePath: key,
          fileName: key.split('/').pop(),
          fileSize: object.size,
          passwordHash: password ? await hashPassword(password) : null,
          expiresAt: getExpirationTime(expiresIn || '1d'),
          viewCount: 0,
          downloadCount: 0,
          createdAt: Date.now(),
          type: 'single'
        };
      }
    }
    
    await env.KV_STORE.put('share:' + shareId, JSON.stringify(shareData));
    
    // Update stats
    const totalShares = parseInt(await env.KV_STORE.get('stats:totalShares') || '0');
    await env.KV_STORE.put('stats:totalShares', String(totalShares + 1));
    
    return jsonResponse({
      success: true,
      shareId,
      shareUrl: '/s/' + shareId
    });
  } catch (e) {
    return jsonResponse({ success: false, message: '创建分享链接失败: ' + e.message }, 500);
  }
}

async function handleGetShareInfo(request, env, shareId) {
  try {
    const shareData = await env.KV_STORE.get('share:' + shareId);
    if (!shareData) {
      return jsonResponse({ success: false, message: '分享链接不存在' }, 404);
    }
    
    const share = JSON.parse(shareData);
    
    // Check expiration
    if (share.expiresAt && Date.now() > share.expiresAt) {
      return jsonResponse({ success: false, message: '分享链接已过期' }, 410);
    }
    
    // Update view count
    share.viewCount++;
    await env.KV_STORE.put('share:' + shareId, JSON.stringify(share));
    
    // Update global stats
    const totalViews = parseInt(await env.KV_STORE.get('stats:totalViews') || '0');
    await env.KV_STORE.put('stats:totalViews', String(totalViews + 1));
    
    if (share.originalFiles && share.originalFiles.length > 0) {
      // Multiple files share
      return jsonResponse({
        success: true,
        type: 'multiple',
        items: share.originalFiles.map(file => ({
          type: 'file',
          path: file.path,
          name: file.name,
          size: file.size
        })),
        totalSize: share.fileSize,
        totalSizeFormatted: formatFileSize(share.fileSize),
        itemCount: share.originalFiles.length,
        hasFolders: false,
        requiresPassword: !!share.passwordHash,
        expiresAt: share.expiresAt
      });
    } else if (share.originalFolder) {
      // Folder share
      return jsonResponse({
        success: true,
        type: 'folder',
        folderPath: share.originalFolder.path,
        folderName: share.originalFolder.name,
        requiresPassword: !!share.passwordHash,
        expiresAt: share.expiresAt
      });
    } else {
      // Single file share
      return jsonResponse({
        success: true,
        type: 'single',
        fileName: share.fileName,
        fileSize: share.fileSize,
        fileSizeFormatted: formatFileSize(share.fileSize),
        requiresPassword: !!share.passwordHash,
        expiresAt: share.expiresAt
      });
    }
  } catch (e) {
    return jsonResponse({ success: false, message: '获取分享信息失败: ' + e.message }, 500);
  }
}

async function handleShareDownload(request, env, shareId) {
  try {
    const shareData = await env.KV_STORE.get('share:' + shareId);
    if (!shareData) {
      return jsonResponse({ success: false, message: '分享链接不存在' }, 404);
    }
    
    const share = JSON.parse(shareData);
    
    // Check expiration
    if (share.expiresAt && Date.now() > share.expiresAt) {
      return jsonResponse({ success: false, message: '分享链接已过期' }, 410);
    }
    
    // 获取请求参数（支持POST请求体和GET查询参数）
    let body = {};
    
    // 首先尝试从查询参数获取
    const url = new URL(request.url);
    const searchParams = url.searchParams;
    searchParams.forEach((value, key) => {
      body[key] = value;
    });
    
    // 然后尝试从请求体获取（如果是POST请求）
    if (request.method === 'POST') {
      try {
        // 尝试解析为JSON
        const postBody = await request.json();
        body = { ...body, ...postBody };
      } catch {
        try {
          // 尝试解析为表单数据
          const formData = await request.formData();
          for (const [key, value] of formData.entries()) {
            body[key] = value;
          }
        } catch {
          // 如果都失败了，保持现有的body
        }
      }
    }
    
    // 检查密码
    if (share.passwordHash) {
      const { password } = body;
      
      if (!password) {
        return jsonResponse({ success: false, message: '请输入密码' }, 401);
      }
      
      const passwordHash = await hashPassword(password);
      if (passwordHash !== share.passwordHash) {
        return jsonResponse({ success: false, message: '密码错误' }, 401);
      }
    }
    
    // 检查是否是文件夹内容请求
    if (body.folderPath) {
      // 返回文件夹内容
      try {
        const folderContents = await listFolderContents(env, body.folderPath);
        return jsonResponse({ 
          success: true, 
          items: folderContents 
        });
      } catch (error) {
        return jsonResponse({ 
          success: false, 
          message: '加载文件夹内容失败: ' + error.message 
        }, 500);
      }
    }
    
    // 检查是否是多个文件分享中的单个文件下载请求
    if (body.itemIndex !== undefined && share.originalFiles) {
      const index = parseInt(body.itemIndex);
      if (index >= 0 && index < share.originalFiles.length) {
        const file = share.originalFiles[index];
        const object = await env.R2_BUCKET.get(file.path);
        if (object) {
          // 更新下载计数
          share.downloadCount++;
          await env.KV_STORE.put('share:' + shareId, JSON.stringify(share));
          
          // 更新全局统计
          const totalDownloads = parseInt(await env.KV_STORE.get('stats:totalDownloads') || '0');
          await env.KV_STORE.put('stats:totalDownloads', String(totalDownloads + 1));
          
          const headers = {
            'Content-Type': object.httpMetadata?.contentType || getMimeType(file.name),
            'Content-Disposition': 'attachment; filename="' + encodeURIComponent(file.name) + '"',
            'Accept-Ranges': 'bytes',
            'Content-Length': object.size.toString()
          };
          return new Response(object.body, {
            status: 200,
            headers
          });
        }
        return jsonResponse({ success: false, message: '文件不存在' }, 404);
      }
    }
    
    // 检查是否是文件夹分享中的文件下载请求
    if (body.filePath && share.originalFolder) {
      const filePath = body.filePath;
      const object = await env.R2_BUCKET.get(filePath);
      if (object) {
        // 更新下载计数
        share.downloadCount++;
        await env.KV_STORE.put('share:' + shareId, JSON.stringify(share));
        
        // 更新全局统计
        const totalDownloads = parseInt(await env.KV_STORE.get('stats:totalDownloads') || '0');
        await env.KV_STORE.put('stats:totalDownloads', String(totalDownloads + 1));
        
        const headers = {
            'Content-Type': object.httpMetadata?.contentType || getMimeType(filePath.split('/').pop()),
            'Content-Disposition': 'attachment; filename="' + encodeURIComponent(filePath.split('/').pop()) + '"',
            'Accept-Ranges': 'bytes',
            'Content-Length': object.size.toString()
          };
        return new Response(object.body, {
          status: 200,
          headers
        });
      }
      return jsonResponse({ success: false, message: '文件不存在' }, 404);
    }
    
    // 检查是否是单个文件分享
    if (share.type === 'single') {
      // 单个文件下载
      const filePath = share.filePath;
      const object = await env.R2_BUCKET.get(filePath);
      
      if (!object) {
        return jsonResponse({ success: false, message: '文件不存在' }, 404);
      }
      
      // 更新下载计数
      share.downloadCount++;
      await env.KV_STORE.put('share:' + shareId, JSON.stringify(share));
      
      // 更新全局统计
      const totalDownloads = parseInt(await env.KV_STORE.get('stats:totalDownloads') || '0');
      await env.KV_STORE.put('stats:totalDownloads', String(totalDownloads + 1));
      
      const headers = {
            'Content-Type': object.httpMetadata?.contentType || getMimeType(share.fileName),
            'Content-Disposition': 'attachment; filename="' + encodeURIComponent(share.fileName) + '"',
            'Accept-Ranges': 'bytes',
            'Content-Length': object.size.toString()
          };
      
      return new Response(object.body, {
        status: 200,
        headers
      });
    }
    
    // 处理批量下载请求
    if (body.batchDownload && body.files && Array.isArray(body.files)) {
      // 创建ZIP文件
      const zipCreator = new ZipCreator();
      
      for (const file of body.files) {
        if (file.type === 'folder') {
          // 添加文件夹
          await zipCreator.addFolderFromR2(env, file.path, file.name + '/');
        } else if (file.path) {
          // 添加单个文件
          const fileName = file.path.split('/').pop();
          await zipCreator.addFileFromR2(env, file.path, fileName);
        } else if (file.index !== undefined && share.originalFiles) {
          // 添加多个文件分享中的文件
          const originalFile = share.originalFiles[file.index];
          if (originalFile) {
            await zipCreator.addFileFromR2(env, originalFile.path, originalFile.name);
          }
        }
      }
      
      if (zipCreator.files.length === 0) {
        return jsonResponse({ success: false, message: '没有找到有效的文件' }, 404);
      }
      
      // 生成ZIP文件
      const zipData = await zipCreator.generate();
      
      // 设置下载头部
      const headers = {
        'Content-Type': 'application/zip',
        'Content-Disposition': 'attachment; filename="share-' + shareId + '.zip"',
        'Content-Length': zipData.length.toString()
      };
      
      return new Response(zipData, {
        status: 200,
        headers
      });
    }
    
    // 对于多个文件或文件夹，返回文件列表的JSON响应
    if (share.originalFiles) {
      return jsonResponse({ 
        success: true, 
        type: 'multiple',
        items: share.originalFiles.map(file => ({
          type: 'file',
          path: file.path,
          name: file.name,
          size: file.size
        })),
        totalSize: share.fileSize,
        totalSizeFormatted: formatFileSize(share.fileSize),
        itemCount: share.originalFiles.length,
        hasFolders: false
      });
    } else if (share.originalFolder) {
      // 返回文件夹内容
      try {
        const folderContents = await listFolderContents(env, share.originalFolder.path);
        return jsonResponse({ 
          success: true, 
          type: 'folder',
          folderPath: share.originalFolder.path,
          folderName: share.originalFolder.name,
          items: folderContents
        });
      } catch (error) {
        return jsonResponse({ 
          success: false, 
          message: '加载文件夹内容失败: ' + error.message 
        }, 500);
      }
    }
    
    // 默认情况 - 不应该到达这里
    return jsonResponse({ success: false, message: '未知错误' }, 500);
  } catch (e) {
    return jsonResponse({ success: false, message: '下载失败: ' + e.message }, 500);
  }
}

// Helper function to list folder contents recursively
async function listFolderContents(env, folderPath) {
  const items = [];
  let prefix = folderPath;
  if (!prefix.endsWith('/')) prefix += '/';
  
  const listed = await env.R2_BUCKET.list({ prefix, delimiter: '/' });
  
  // Add files
  if (listed.objects) {
    for (const obj of listed.objects) {
      // Skip .folder placeholder files
      if (obj.key.endsWith('/.folder')) continue;
      
      items.push({
        path: obj.key,
        name: obj.key.slice(prefix.length),
        type: 'file',
        size: obj.size
      });
    }
  }
  
  // Add subfolders
  if (listed.delimitedPrefixes) {
    for (const subFolderPath of listed.delimitedPrefixes) {
      const subFolderName = subFolderPath.slice(prefix.length, -1);
      if (subFolderName) {
        items.push({
          path: subFolderPath.slice(0, -1),
          name: subFolderName,
          type: 'folder'
        });
      }
    }
  }
  
  return items;
}

// ============================================================================
// ADMIN HANDLERS
// ============================================================================

async function handleGetStats(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  
  try {
    const totalShares = parseInt(await env.KV_STORE.get('stats:totalShares') || '0');
    const totalViews = parseInt(await env.KV_STORE.get('stats:totalViews') || '0');
    const totalDownloads = parseInt(await env.KV_STORE.get('stats:totalDownloads') || '0');
    
    return jsonResponse({
      success: true,
      totalShares,
      totalViews,
      totalDownloads
    });
  } catch (e) {
    return jsonResponse({ success: false, message: '获取统计数据失败: ' + e.message }, 500);
  }
}

async function handleListShares(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  
  try {
    const shares = [];
    let cursor;
    
    do {
      const listed = await env.KV_STORE.list({ prefix: 'share:', cursor });
      for (const key of listed.keys) {
        const data = await env.KV_STORE.get(key.name);
        if (data) {
          const share = JSON.parse(data);
          shares.push({
            ...share,
            fileSizeFormatted: formatFileSize(share.fileSize),
            isExpired: share.expiresAt && Date.now() > share.expiresAt
          });
        }
      }
      cursor = listed.list_complete ? null : listed.cursor;
    } while (cursor);
    
    // Sort by creation date, newest first
    shares.sort((a, b) => b.createdAt - a.createdAt);
    
    return jsonResponse({ success: true, shares });
  } catch (e) {
    return jsonResponse({ success: false, message: '获取分享列表失败: ' + e.message }, 500);
  }
}

async function handleDeleteShare(request, env, shareId) {
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  
  try {
    await env.KV_STORE.delete('share:' + shareId);
    
    // Update stats
    const totalShares = parseInt(await env.KV_STORE.get('stats:totalShares') || '0');
    if (totalShares > 0) {
      await env.KV_STORE.put('stats:totalShares', String(totalShares - 1));
    }
    
    return jsonResponse({ success: true, message: '分享链接已删除' });
  } catch (e) {
    return jsonResponse({ success: false, message: '删除分享链接失败: ' + e.message }, 500);
  }
}

async function handleListUsers(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  
  try {
    const users = [];
    let cursor;
    
    do {
      const listed = await env.KV_STORE.list({ prefix: 'user:', cursor });
      for (const key of listed.keys) {
        const data = await env.KV_STORE.get(key.name);
        if (data) {
          const user = JSON.parse(data);
          users.push({
            email: user.email,
            role: user.role,
            createdAt: user.createdAt
          });
        }
      }
      cursor = listed.list_complete ? null : listed.cursor;
    } while (cursor);
    
    return jsonResponse({ success: true, users });
  } catch (e) {
    return jsonResponse({ success: false, message: '获取用户列表失败: ' + e.message }, 500);
  }
}

async function handleCreateUser(request, env) {
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  
  try {
    const body = await request.json();
    const { email, password } = body;
    
    if (!email || !password) {
      return jsonResponse({ success: false, message: '请提供邮箱和密码' }, 400);
    }
    
    // Check if user already exists
    const existing = await env.KV_STORE.get('user:' + email);
    if (existing) {
      return jsonResponse({ success: false, message: '用户已存在' }, 409);
    }
    
    const userData = {
      email,
      passwordHash: await hashPassword(password),
      role: 'user',
      createdAt: Date.now()
    };
    
    await env.KV_STORE.put('user:' + email, JSON.stringify(userData));
    
    return jsonResponse({ success: true, message: '用户创建成功', email });
  } catch (e) {
    return jsonResponse({ success: false, message: '创建用户失败: ' + e.message }, 500);
  }
}

async function handleDeleteUser(request, env, email) {
  const auth = await requireAdmin(request, env);
  if (auth instanceof Response) return auth;
  
  try {
    const decodedEmail = decodeURIComponent(email);
    await env.KV_STORE.delete('user:' + decodedEmail);
    
    return jsonResponse({ success: true, message: '用户已删除' });
  } catch (e) {
    return jsonResponse({ success: false, message: '删除用户失败: ' + e.message }, 500);
  }
}

async function handleCheckAuth(request, env) {
  const auth = await verifyAuth(request, env);
  if (!auth) {
    return jsonResponse({ authenticated: false });
  }
  return jsonResponse({ authenticated: true, role: auth.role, email: auth.email });
}

// ============================================================================
// HTML PAGES
// ============================================================================

const CSS_STYLES = `
<style>
  * {
    margin: 0;
    padding: 0;
    box-sizing: border-box;
  }
  
  :root {
    --primary: #6366f1;
    --primary-dark: #4f46e5;
    --primary-light: #818cf8;
    --secondary: #8b5cf6;
    --accent: #06b6d4;
    --background: #0f172a;
    --surface: #1e293b;
    --surface-light: #334155;
    --text: #f8fafc;
    --text-muted: #94a3b8;
    --success: #10b981;
    --warning: #f59e0b;
    --error: #ef4444;
    --gradient: linear-gradient(135deg, #6366f1 0%, #8b5cf6 50%, #06b6d4 100%);
  }
  
  body {
    font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    background: var(--background);
    color: var(--text);
    min-height: 100vh;
    line-height: 1.6;
  }
  
  .container {
    max-width: 1200px;
    margin: 0 auto;
    padding: 20px;
  }
  
  /* Buttons */
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 10px 20px;
    border: none;
    border-radius: 8px;
    font-size: 14px;
    font-weight: 500;
    cursor: pointer;
    transition: all 0.2s ease;
    text-decoration: none;
  }
  
  .btn-primary {
    background: var(--gradient);
    color: white;
  }
  
  .btn-primary:hover {
    transform: translateY(-2px);
    box-shadow: 0 10px 20px rgba(99, 102, 241, 0.3);
  }
  
  .btn-secondary {
    background: var(--surface-light);
    color: var(--text);
  }
  
  .btn-secondary:hover {
    background: var(--surface);
  }
  
  .btn-danger {
    background: var(--error);
    color: white;
  }
  
  .btn-danger:hover {
    background: #dc2626;
  }
  
  .btn-sm {
    padding: 6px 12px;
    font-size: 12px;
  }
  
  /* Forms */
  .form-group {
    margin-bottom: 20px;
  }
  
  .form-label {
    display: block;
    margin-bottom: 8px;
    font-weight: 500;
    color: var(--text-muted);
  }
  
  .form-input {
    width: 100%;
    padding: 12px 16px;
    background: var(--surface);
    border: 1px solid var(--surface-light);
    border-radius: 8px;
    color: var(--text);
    font-size: 14px;
    transition: all 0.2s ease;
  }
  
  .form-input:focus {
    outline: none;
    border-color: var(--primary);
    box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.2);
  }
  
  .form-select {
    width: 100%;
    padding: 12px 16px;
    background: var(--surface);
    border: 1px solid var(--surface-light);
    border-radius: 8px;
    color: var(--text);
    font-size: 14px;
    cursor: pointer;
  }
  
  /* Cards */
  .card {
    background: var(--surface);
    border-radius: 16px;
    padding: 24px;
    box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);
  }
  
  .card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 20px;
  }
  
  .card-title {
    font-size: 18px;
    font-weight: 600;
  }
  
  /* Tables */
  .table-container {
    overflow-x: auto;
  }
  
  table {
    width: 100%;
    border-collapse: collapse;
  }
  
  th, td {
    padding: 12px 16px;
    text-align: left;
    border-bottom: 1px solid var(--surface-light);
  }
  
  th {
    font-weight: 600;
    color: var(--text-muted);
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }
  
  tr:hover {
    background: var(--surface-light);
  }
  
  /* Modal */
  .modal-overlay {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(0, 0, 0, 0.7);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 1000;
    opacity: 0;
    visibility: hidden;
    transition: all 0.3s ease;
  }
  
  .modal-overlay.active {
    opacity: 1;
    visibility: visible;
  }
  
  .modal {
    background: var(--surface);
    border-radius: 16px;
    padding: 24px;
    width: 90%;
    max-width: 500px;
    transform: scale(0.9);
    transition: all 0.3s ease;
    max-height: 90vh;
    overflow-y: auto;
  }
  
  .modal-overlay.active .modal {
    transform: scale(1);
  }
  
  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 20px;
  }
  
  .modal-title {
    font-size: 20px;
    font-weight: 600;
  }
  
  .modal-close {
    background: none;
    border: none;
    color: var(--text-muted);
    font-size: 24px;
    cursor: pointer;
    padding: 0;
    line-height: 1;
  }
  
  .modal-close:hover {
    color: var(--text);
  }
  
  /* Preview Modal - Full Screen */
  .preview-overlay {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(0, 0, 0, 0.95);
    display: flex;
    flex-direction: column;
    z-index: 2000;
    opacity: 0;
    visibility: hidden;
    transition: all 0.3s ease;
  }
  
  .preview-overlay.active {
    opacity: 1;
    visibility: visible;
  }
  
  .preview-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 16px 24px;
    background: var(--surface);
    border-bottom: 1px solid var(--surface-light);
  }
  
  .preview-filename {
    font-weight: 600;
    color: var(--text);
  }
  
  .preview-actions {
    display: flex;
    gap: 12px;
  }
  
  .preview-content {
    flex: 1;
    overflow: auto;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }
  
  .preview-image {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
  }
  
  .preview-text {
    width: 100%;
    height: 100%;
    background: var(--surface);
    border-radius: 8px;
    padding: 20px;
    overflow: auto;
    font-family: 'Monaco', 'Menlo', 'Ubuntu Mono', monospace;
    font-size: 14px;
    line-height: 1.6;
    white-space: pre-wrap;
    word-wrap: break-word;
  }
  
  .preview-pdf {
    width: 100%;
    height: 100%;
    border: none;
    border-radius: 8px;
  }
  
  .preview-video, .preview-audio {
    max-width: 100%;
    max-height: 100%;
  }
  
  .preview-markdown {
    width: 100%;
    max-width: 900px;
    height: 100%;
    background: var(--surface);
    border-radius: 8px;
    padding: 40px;
    overflow: auto;
    line-height: 1.8;
  }
  
  .preview-markdown h1, .preview-markdown h2, .preview-markdown h3 {
    margin-top: 24px;
    margin-bottom: 16px;
    color: var(--text);
  }
  
  .preview-markdown p {
    margin-bottom: 16px;
  }
  
  .preview-markdown code {
    background: var(--background);
    padding: 2px 6px;
    border-radius: 4px;
    font-family: 'Monaco', 'Menlo', monospace;
  }
  
  .preview-markdown pre {
    background: var(--background);
    padding: 16px;
    border-radius: 8px;
    overflow-x: auto;
    margin-bottom: 16px;
  }
  
  .preview-markdown pre code {
    background: none;
    padding: 0;
  }
  
  .preview-markdown blockquote {
    border-left: 4px solid var(--primary);
    padding-left: 16px;
    margin: 16px 0;
    color: var(--text-muted);
  }
  
  .preview-markdown ul, .preview-markdown ol {
    margin-bottom: 16px;
    padding-left: 24px;
  }
  
  .preview-markdown li {
    margin-bottom: 8px;
  }
  
  .preview-markdown a {
    color: var(--primary);
  }
  
  .preview-markdown img {
    max-width: 100%;
    border-radius: 8px;
  }
  
  .preview-markdown table {
    width: 100%;
    border-collapse: collapse;
    margin-bottom: 16px;
  }
  
  .preview-markdown th, .preview-markdown td {
    border: 1px solid var(--surface-light);
    padding: 8px 12px;
  }
  
  .preview-office {
    width: 100%;
    height: 100%;
    background: white;
    border-radius: 8px;
  }
  
  .preview-loading {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 16px;
    color: var(--text-muted);
  }
  
  .preview-error {
    text-align: center;
    color: var(--error);
  }
  
  /* Toast */
  .toast-container {
    position: fixed;
    top: 20px;
    right: 20px;
    z-index: 3000;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  
  .toast {
    padding: 16px 20px;
    border-radius: 8px;
    color: white;
    font-weight: 500;
    animation: slideIn 0.3s ease;
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 300px;
  }
  
  .toast-success {
    background: var(--success);
  }
  
  .toast-error {
    background: var(--error);
  }
  
  .toast-info {
    background: var(--primary);
  }
  
  @keyframes slideIn {
    from {
      transform: translateX(100%);
      opacity: 0;
    }
    to {
      transform: translateX(0);
      opacity: 1;
    }
  }
  
  /* Header */
  .header {
    background: var(--surface);
    padding: 16px 24px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    border-bottom: 1px solid var(--surface-light);
  }
  
  .logo {
    font-size: 24px;
    font-weight: 700;
    background: var(--gradient);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
    background-clip: text;
  }
  
  .header-actions {
    display: flex;
    gap: 12px;
  }
  
  /* Breadcrumb */
  .breadcrumb {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 16px 0;
    flex-wrap: wrap;
  }
  
  .breadcrumb-item {
    color: var(--text-muted);
    text-decoration: none;
    transition: color 0.2s;
  }
  
  .breadcrumb-item:hover {
    color: var(--primary);
  }
  
  .breadcrumb-item.active {
    color: var(--text);
  }
  
  .breadcrumb-separator {
    color: var(--text-muted);
  }
  
  /* File List */
  .file-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
    gap: 16px;
  }
  
  .file-item {
    background: var(--surface);
    border-radius: 12px;
    padding: 16px;
    cursor: pointer;
    transition: all 0.2s ease;
    border: 1px solid transparent;
    position: relative;
    overflow: hidden;
  }
  
  .file-item:hover {
    border-color: var(--primary);
    transform: translateY(-2px);
  }
  
  .file-item.selected {
    border-color: var(--primary);
    background: rgba(99, 102, 241, 0.1);
  }
  
  /* Custom Checkbox */
  .file-checkbox {
    position: absolute;
    top: 8px;
    left: 8px;
    opacity: 0;
    transition: opacity 0.2s ease;
  }
  
  .file-item:hover .file-checkbox,
  .file-item.selected .file-checkbox {
    opacity: 1;
  }
  
  .custom-checkbox {
    position: relative;
    display: inline-block;
    width: 18px;
    height: 18px;
    cursor: pointer;
  }
  
  .custom-checkbox input {
    position: absolute;
    opacity: 0;
    cursor: pointer;
    height: 0;
    width: 0;
  }
  
  .checkmark {
    position: absolute;
    top: 0;
    left: 0;
    height: 18px;
    width: 18px;
    background-color: var(--surface-light);
    border-radius: 4px;
    transition: all 0.2s ease;
  }
  
  .custom-checkbox:hover input ~ .checkmark {
    background-color: var(--primary-light);
  }
  
  .custom-checkbox input:checked ~ .checkmark {
    background-color: var(--primary);
  }
  
  .checkmark:after {
    content: "";
    position: absolute;
    display: none;
  }
  
  .custom-checkbox input:checked ~ .checkmark:after {
    display: block;
  }
  
  .custom-checkbox .checkmark:after {
      display: none;
    }
  
  /* File Actions */
  .file-actions {
    display: none;
  }
  
  .file-icon {
    font-size: 48px;
    margin-bottom: 12px;
    text-align: center;
  }
  
  .file-name {
    font-weight: 500;
    text-align: center;
    word-break: break-all;
    margin-bottom: 4px;
  }
  
  .file-meta {
    font-size: 12px;
    color: var(--text-muted);
    text-align: center;
  }
  
  /* Stats Cards */
  .stats-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    gap: 20px;
    margin-bottom: 30px;
  }
  
  .stat-card {
    background: var(--surface);
    border-radius: 16px;
    padding: 24px;
    text-align: center;
  }
  
  .stat-value {
    font-size: 36px;
    font-weight: 700;
    background: var(--gradient);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
    background-clip: text;
  }
  
  .stat-label {
    color: var(--text-muted);
    font-size: 14px;
    margin-top: 8px;
  }
  
  /* Tabs */
  .tabs {
    display: flex;
    gap: 4px;
    background: var(--surface);
    padding: 4px;
    border-radius: 12px;
    margin-bottom: 24px;
  }
  
  .tab {
    flex: 1;
    padding: 12px 20px;
    border: none;
    background: transparent;
    color: var(--text-muted);
    font-size: 14px;
    font-weight: 500;
    cursor: pointer;
    border-radius: 8px;
    transition: all 0.2s ease;
  }
  
  .tab.active {
    background: var(--primary);
    color: white;
  }
  
  .tab:hover:not(.active) {
    color: var(--text);
  }
  
  .tab-content {
    display: none;
  }
  
  .tab-content.active {
    display: block;
  }
  
  /* Badge */
  .badge {
    display: inline-block;
    padding: 4px 8px;
    border-radius: 4px;
    font-size: 12px;
    font-weight: 500;
  }
  
  .badge-success {
    background: rgba(16, 185, 129, 0.2);
    color: var(--success);
  }
  
  .badge-warning {
    background: rgba(245, 158, 11, 0.2);
    color: var(--warning);
  }
  
  .badge-error {
    background: rgba(239, 68, 68, 0.2);
    color: var(--error);
  }
  
  .badge-info {
    background: rgba(99, 102, 241, 0.2);
    color: var(--primary);
  }
  
  /* Login Page */
  .login-container {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--background);
    padding: 20px;
  }
  
  .login-card {
    background: var(--surface);
    border-radius: 24px;
    padding: 40px;
    width: 100%;
    max-width: 420px;
    box-shadow: 0 25px 50px rgba(0, 0, 0, 0.25);
  }
  
  .login-header {
    text-align: center;
    margin-bottom: 32px;
  }
  
  .login-logo {
    font-size: 32px;
    font-weight: 700;
    background: var(--gradient);
    -webkit-background-clip: text;
    -webkit-text-fill-color: transparent;
    background-clip: text;
    margin-bottom: 8px;
  }
  
  .login-subtitle {
    color: var(--text-muted);
  }
  
  .login-tabs {
    display: flex;
    gap: 4px;
    background: var(--background);
    padding: 4px;
    border-radius: 12px;
    margin-bottom: 24px;
  }
  
  .login-tab {
    flex: 1;
    padding: 12px;
    border: none;
    background: transparent;
    color: var(--text-muted);
    font-size: 14px;
    font-weight: 500;
    cursor: pointer;
    border-radius: 8px;
    transition: all 0.2s ease;
  }
  
  .login-tab.active {
    background: var(--primary);
    color: white;
  }
  
  /* Share Page */
  .share-container {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--background);
    padding: 20px;
  }
  
  .share-card {
    background: var(--surface);
    border-radius: 24px;
    padding: 40px;
    width: 100%;
    max-width: 480px;
    text-align: center;
  }
  
  .share-icon {
    font-size: 64px;
    margin-bottom: 20px;
  }
  
  .share-filename {
    font-size: 20px;
    font-weight: 600;
    margin-bottom: 8px;
    word-break: break-all;
  }
  
  .share-filesize {
    color: var(--text-muted);
    margin-bottom: 24px;
  }
  
  .share-expired {
    color: var(--error);
    font-size: 18px;
  }
  
  /* Empty State */
  .empty-state {
    text-align: center;
    padding: 60px 20px;
    color: var(--text-muted);
  }
  
  .empty-icon {
    font-size: 64px;
    margin-bottom: 16px;
    opacity: 0.5;
  }
  
  /* Responsive */
  @media (max-width: 768px) {
    .header {
      flex-direction: column;
      gap: 16px;
    }
    
    .header-actions {
      width: 100%;
      justify-content: center;
    }
    
    .file-grid {
      grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    }
    
    .stats-grid {
      grid-template-columns: 1fr;
    }
    
    .tabs {
      flex-direction: column;
    }
    
    .preview-header {
      flex-direction: column;
      gap: 12px;
    }
  }
  
  /* Loading Spinner */
  .spinner {
    width: 40px;
    height: 40px;
    border: 3px solid var(--surface-light);
    border-top-color: var(--primary);
    border-radius: 50%;
    animation: spin 1s linear infinite;
  }
  
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  
  .loading-overlay {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(15, 23, 42, 0.8);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 3000;
  }
  
  /* Context Menu */
  .context-menu {
    position: fixed;
    background: var(--surface);
    border-radius: 8px;
    padding: 8px 0;
    min-width: 160px;
    box-shadow: 0 10px 40px rgba(0, 0, 0, 0.3);
    z-index: 1500;
    display: none;
  }
  
  .context-menu.active {
    display: block;
  }
  
  .context-menu-item {
    padding: 10px 16px;
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 10px;
    transition: background 0.2s;
  }
  
  .context-menu-item:hover {
    background: var(--surface-light);
  }
  
  .context-menu-item.danger {
    color: var(--error);
  }
  
  /* Toolbar */
  .toolbar {
    display: flex;
    gap: 12px;
    margin-bottom: 20px;
    flex-wrap: wrap;
  }
  
  /* Upload Area */
  .upload-area {
    border: 2px dashed var(--surface-light);
    border-radius: 12px;
    padding: 40px;
    text-align: center;
    cursor: pointer;
    transition: all 0.2s ease;
  }
  
  .upload-area:hover, .upload-area.dragover {
    border-color: var(--primary);
    background: rgba(99, 102, 241, 0.1);
  }
  
  .upload-area input {
    display: none;
  }
</style>
`;

const LOGIN_PAGE = `
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>登录</title>
  ${CSS_STYLES}
</head>
<body>
  <div class="login-container">
    <div class="login-card">
      <div class="login-header">
        <div class="login-logo">文件存储桶</div>
        <div class="login-subtitle">Cloudflare R2 Object Storage</div>
      </div>
      
      <div class="login-tabs">
        <button class="login-tab active" onclick="switchLoginTab('admin')">管理员登录</button>
        <button class="login-tab" onclick="switchLoginTab('user')">用户登录</button>
      </div>
      
      <form id="loginForm" onsubmit="handleLogin(event)">
        <div id="emailField" class="form-group" style="display: none;">
          <label class="form-label">邮箱</label>
          <input type="email" id="email" class="form-input" placeholder="请输入邮箱">
        </div>
        
        <div class="form-group">
          <label class="form-label">密码</label>
          <input type="password" id="password" class="form-input" placeholder="请输入密码" required>
        </div>
        
        <button type="submit" class="btn btn-primary" style="width: 100%;">
          登录
        </button>
      </form>
    </div>
  </div>
  
  <div class="toast-container" id="toastContainer"></div>
  
  <script>
    let isAdminLogin = true;
    
    function switchLoginTab(type) {
      isAdminLogin = type === 'admin';
      document.querySelectorAll('.login-tab').forEach((tab, index) => {
        tab.classList.toggle('active', (index === 0 && isAdminLogin) || (index === 1 && !isAdminLogin));
      });
      document.getElementById('emailField').style.display = isAdminLogin ? 'none' : 'block';
    }
    
    async function handleLogin(e) {
      e.preventDefault();
      
      const password = document.getElementById('password').value;
      const email = document.getElementById('email').value;
      
      try {
        const response = await fetch('/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            isAdmin: isAdminLogin,
            email: isAdminLogin ? undefined : email,
            password
          })
        });
        
        const data = await response.json();
        
        if (data.success) {
          showToast('登录成功', 'success');
          setTimeout(() => {
            window.location.href = '/';
          }, 500);
        } else {
          showToast(data.message || '登录失败', 'error');
        }
      } catch (error) {
        showToast('登录失败: ' + error.message, 'error');
      }
    }
    
    function showToast(message, type = 'info') {
      const container = document.getElementById('toastContainer');
      const toast = document.createElement('div');
      toast.className = 'toast toast-' + type;
      toast.textContent = message;
      container.appendChild(toast);
      
      setTimeout(() => {
        toast.remove();
      }, 3000);
    }
  </script>
</body>
</html>
`;

const INDEX_PAGE = `
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>文件存储桶</title>
  ${CSS_STYLES}
  <script src="https://cdn.jsdelivr.net/npm/marked/marked.min.js"></script>
  <script src="https://cdn.jsdelivr.net/npm/mammoth@1.6.0/mammoth.browser.min.js"></script>
</head>
<body>
  <div class="header">
    <div class="logo">Cloudflare R2 Object Storage</div>
    <div class="header-actions">
      <button class="btn btn-secondary" onclick="window.location.href='/admin.html'">管理后台</button>
      <button class="btn btn-secondary" onclick="logout()">退出登录</button>
    </div>
  </div>
  
  <div class="container">
    <div class="breadcrumb" id="breadcrumb"></div>
    
    <div class="toolbar" style="display: flex; justify-content: space-between; align-items: center;">
      <div>
        <button class="btn btn-primary" onclick="showNewFolderModal()">
          📁 新建文件夹
        </button>
        <button class="btn btn-primary" onclick="document.getElementById('fileInput').click()">
          📤 上传文件
        </button>
        <input type="file" id="fileInput" multiple style="display: none;" onchange="handleFileUpload(event)">
      </div>
      <div id="fileActionButtons" style="display: none; gap: 8px;">
        <button class="btn btn-primary" onclick="handleDownloadSelected()">
          📥 下载
        </button>
        <button class="btn btn-secondary" onclick="handleShareSelected()">
          🔗 分享
        </button>
        <button class="btn btn-secondary" onclick="handleRenameSelected()">
          ✏️ 重命名
        </button>
        <button class="btn btn-danger" onclick="handleDeleteSelected()">
          🗑️ 删除
        </button>
      </div>
    </div>
    
    <input type="file" id="dragFileInput" multiple style="display: none;" onchange="handleFileUpload(event)">
    
    <div class="card">
      <div id="fileList" class="file-grid"></div>
      <div id="emptyState" class="empty-state" style="display: none;">
        <div class="empty-icon">📂</div>
        <div>此文件夹为空</div>
      </div>
    </div>
  </div>
  
  <!-- New Folder Modal -->
  <div class="modal-overlay" id="newFolderModal">
    <div class="modal">
      <div class="modal-header">
        <div class="modal-title">新建文件夹</div>
        <button class="modal-close" onclick="closeModal('newFolderModal')">&times;</button>
      </div>
      <form onsubmit="createFolder(event)">
        <div class="form-group">
          <label class="form-label">文件夹名称</label>
          <input type="text" id="folderName" class="form-input" placeholder="请输入文件夹名称" required>
        </div>
        <button type="submit" class="btn btn-primary" style="width: 100%;">创建</button>
      </form>
    </div>
  </div>
  
  <!-- Rename Modal -->
  <div class="modal-overlay" id="renameModal">
    <div class="modal">
      <div class="modal-header">
        <div class="modal-title">重命名</div>
        <button class="modal-close" onclick="closeModal('renameModal')">&times;</button>
      </div>
      <form onsubmit="renameFile(event)">
        <div class="form-group">
          <label class="form-label">新名称</label>
          <input type="text" id="newFileName" class="form-input" required>
        </div>
        <input type="hidden" id="renameFilePath">
        <button type="submit" class="btn btn-primary" style="width: 100%;">确认</button>
      </form>
    </div>
  </div>
  
  <!-- Share Modal -->
  <div class="modal-overlay" id="shareModal">
    <div class="modal">
      <div class="modal-header">
        <div class="modal-title">创建分享链接</div>
        <button class="modal-close" onclick="closeModal('shareModal')">&times;</button>
      </div>
      <form onsubmit="createShare(event)">
        <div class="form-group">
          <label class="form-label">分享密码（留空则无密码）</label>
          <input type="text" id="sharePassword" class="form-input" placeholder="可选">
        </div>
        <div class="form-group">
          <label class="form-label">有效期</label>
          <select id="shareExpiry" class="form-select">
            <option value="1h">1小时</option>
            <option value="1d" selected>1天</option>
            <option value="1m">1个月</option>
            <option value="permanent">永久有效</option>
          </select>
        </div>
        <input type="hidden" id="shareFilePath">
        <button type="submit" class="btn btn-primary" style="width: 100%;">创建分享链接</button>
      </form>
    </div>
  </div>
  
  <!-- Share Result Modal -->
  <div class="modal-overlay" id="shareResultModal">
    <div class="modal">
      <div class="modal-header">
        <div class="modal-title">分享链接已创建</div>
        <button class="modal-close" onclick="closeModal('shareResultModal')">&times;</button>
      </div>
      <div class="form-group">
        <label class="form-label">分享链接</label>
        <input type="text" id="shareResultUrl" class="form-input" readonly>
      </div>
      <button class="btn btn-primary" style="width: 100%;" onclick="copyShareLink()">复制链接</button>
    </div>
  </div>
  
  <!-- Preview Modal -->
  <div class="preview-overlay" id="previewOverlay">
    <div class="preview-header">
      <div class="preview-filename" id="previewFilename"></div>
      <div class="preview-actions">
        <button class="btn btn-primary" id="previewDownloadBtn">下载</button>
        <button class="btn btn-secondary" onclick="closePreview()">关闭</button>
      </div>
    </div>
    <div class="preview-content" id="previewContent">
      <div class="preview-loading">
        <div class="spinner"></div>
        <div>加载中...</div>
      </div>
    </div>
  </div>
  
  <div class="toast-container" id="toastContainer"></div>
  
  <div class="loading-overlay" id="loadingOverlay" style="display: none;">
    <div class="spinner"></div>
  </div>
  
  <script>
    let currentPath = '/';
    
    async function checkAuth() {
      try {
        const response = await fetch('/api/auth/check');
        const data = await response.json();
        if (!data.authenticated) {
          window.location.href = '/login.html';
        }
      } catch (error) {
        window.location.href = '/login.html';
      }
    }
    
    // Initialize drag and drop upload
    function initDragAndDrop() {
      const dragFileInput = document.getElementById('dragFileInput');
      const body = document.body;
      
      // Create a visual indicator for drag over
      const dragIndicator = document.createElement('div');
      dragIndicator.id = 'dragIndicator';
      dragIndicator.style.position = 'fixed';
      dragIndicator.style.top = '0';
      dragIndicator.style.left = '0';
      dragIndicator.style.right = '0';
      dragIndicator.style.bottom = '0';
      dragIndicator.style.background = 'rgba(99, 102, 241, 0.2)';
      dragIndicator.style.border = '3px dashed var(--primary)';
      dragIndicator.style.display = 'none';
      dragIndicator.style.zIndex = '9999';
      dragIndicator.style.flexDirection = 'column';
      dragIndicator.style.alignItems = 'center';
      dragIndicator.style.justifyContent = 'center';
      dragIndicator.innerHTML = '<div style="font-size: 64px; margin-bottom: 20px;">📤</div><div style="font-size: 24px; font-weight: 500;">释放文件以上传</div>';
      body.appendChild(dragIndicator);
      
      // Check if dragged item contains files
      function hasFiles(dataTransfer) {
        return dataTransfer.types.includes('Files') && dataTransfer.files.length > 0;
      }
      
      // Check if dragged item contains links or text
      function hasLinksOrText(dataTransfer) {
        return dataTransfer.types.includes('text/uri-list') || dataTransfer.types.includes('text/plain');
      }
      
      // Document-wide drag events
      body.addEventListener('dragover', (e) => {
        e.preventDefault();
        
        // Only show drag indicator if dragging files, not links or text
        if (hasFiles(e.dataTransfer) && !hasLinksOrText(e.dataTransfer)) {
          document.getElementById('dragIndicator').style.display = 'flex';
        } else {
          document.getElementById('dragIndicator').style.display = 'none';
        }
      });
      
      body.addEventListener('dragleave', (e) => {
        e.preventDefault();
        // Check if the drag is leaving the entire document
        const rect = body.getBoundingClientRect();
        const x = e.clientX;
        const y = e.clientY;
        
        if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
          document.getElementById('dragIndicator').style.display = 'none';
        }
      });
      
      body.addEventListener('drop', (e) => {
        e.preventDefault();
        document.getElementById('dragIndicator').style.display = 'none';
        
        // Only handle file drops, not text/link drops
        if (hasFiles(e.dataTransfer) && !hasLinksOrText(e.dataTransfer)) {
          // Create a custom event to handle the dropped files
          const fileList = e.dataTransfer.files;
          const event = new Event('change');
          
          // Create a new input element each time to avoid issues with readonly files property
          const newInput = document.createElement('input');
          newInput.type = 'file';
          newInput.multiple = true;
          newInput.id = 'dragFileInput';
          newInput.style.display = 'none';
          newInput.onchange = handleFileUpload;
          
          // Replace the old input element
          const oldInput = document.getElementById('dragFileInput');
          oldInput.parentNode.replaceChild(newInput, oldInput);
          
          // Set files property on the new input
          Object.defineProperty(newInput, 'files', {
            value: fileList,
            writable: false
          });
          
          // Dispatch the change event
          newInput.dispatchEvent(event);
        }
      });
    }
    
    async function loadFiles() {
      showLoading(true);
      try {
        const response = await fetch('/api/files' + currentPath);
        const data = await response.json();
        
        if (!data.success) {
          if (response.status === 401) {
            window.location.href = '/login.html';
            return;
          }
          throw new Error(data.message);
        }
        
        renderBreadcrumb();
        renderFiles(data.folders, data.files);
      } catch (error) {
        showToast('加载文件失败: ' + error.message, 'error');
      } finally {
        showLoading(false);
      }
    }
    
    function renderBreadcrumb() {
      const breadcrumb = document.getElementById('breadcrumb');
      const parts = currentPath.split('/').filter(p => p);
      
      let html = '<a href="#" class="breadcrumb-item" onclick="navigateTo(\\'/\\')">🏠 根目录</a>';
      
      let path = '';
      parts.forEach((part, index) => {
        path += '/' + part;
        const isLast = index === parts.length - 1;
        html += '<span class="breadcrumb-separator">/</span>';
        if (isLast) {
          html += '<span class="breadcrumb-item active">' + part + '</span>';
        } else {
          html += '<a href="#" class="breadcrumb-item" onclick="navigateTo(\\'' + path + '\\')">' + part + '</a>';
        }
      });
      
      breadcrumb.innerHTML = html;
    }
    
    function renderFiles(folders, files) {
      const fileList = document.getElementById('fileList');
      const emptyState = document.getElementById('emptyState');
      
      if (folders.length === 0 && files.length === 0) {
        fileList.innerHTML = '';
        emptyState.style.display = 'block';
        return;
      }
      
      emptyState.style.display = 'none';
      
      let html = '';
      
      // Render folders
      folders.forEach(folder => {
        const isSelected = selectedFiles.includes(folder.path);
        const selectedClass = isSelected ? 'selected' : '';
        html += \`
          <div class="file-item \${selectedClass}" data-path="\${folder.path}" ondblclick="navigateTo('\${folder.path}')" onclick="selectFile('\${folder.path}')"
               ondragover="handleDragOver(event, '\${folder.path}')" ondrop="handleDrop(event, '\${folder.path}')" ondragenter="handleDragEnter(event)">
            <div class="file-icon">📁</div>
            <div class="file-name">\${escapeHtml(folder.name)}</div>
            <div class="file-meta">文件夹</div>
          </div>
        \`;
      });
      
      // Render files
      files.forEach(file => {
        const icon = getFileIcon(file.name);
        const previewable = file.previewType ? 'true' : 'false';
        const previewType = file.previewType || '';
        const isSelected = selectedFiles.includes(file.path);
        const selectedClass = isSelected ? 'selected' : '';
        html += \`
          <div class="file-item \${selectedClass}" data-path="\${file.path}" ondblclick="handleFileClick('\${file.path}', '\${previewType}', '\${escapeHtml(file.name)}')" 
               data-previewable="\${previewable}" onclick="selectFile('\${file.path}')" draggable="true" ondragstart="handleDragStart(event, '\${file.path}')">
            <div class="file-icon">\${icon}</div>
            <div class="file-name">\${escapeHtml(file.name)}</div>
            <div class="file-meta">\${file.sizeFormatted}\${previewType ? ' <span class="badge badge-info">可预览</span>' : ''}</div>
          </div>
        \`;
      });
      
      fileList.innerHTML = html;
    }
    
    function handleFileClick(path, previewType, filename) {
      if (previewType) {
        previewFile(path, previewType, filename);
      } else {
        // 如果不支持预览，取消选择
        selectedFiles = selectedFiles.filter(p => p !== path);
        // 更新UI
        const fileActionButtons = document.getElementById('fileActionButtons');
        if (fileActionButtons) {
          fileActionButtons.style.display = selectedFiles.length > 0 ? 'flex' : 'none';
        }
        const bulkDownloadBtn = document.getElementById('bulkDownloadBtn');
        if (bulkDownloadBtn) {
          bulkDownloadBtn.style.display = selectedFiles.length > 1 ? 'inline-flex' : 'none';
        }
        updateFileSelectionVisuals();
      }
    }
    
    function getFileIcon(filename) {
      const ext = filename.split('.').pop().toLowerCase();
      const icons = {
        'pdf': '📕',
        'doc': '📘', 'docx': '📘',
        'xls': '📗', 'xlsx': '📗',
        'ppt': '📙', 'pptx': '📙',
        'jpg': '🖼️', 'jpeg': '🖼️', 'png': '🖼️', 'gif': '🖼️', 'svg': '🖼️', 'webp': '🖼️',
        'mp3': '🎵', 'wav': '🎵', 'flac': '🎵',
        'mp4': '🎬', 'avi': '🎬', 'mkv': '🎬', 'mov': '🎬',
        'zip': '📦', 'rar': '📦', '7z': '📦', 'tar': '📦', 'gz': '📦',
        'js': '📜', 'ts': '📜', 'py': '📜', 'java': '📜', 'cpp': '📜', 'c': '📜',
        'html': '🌐', 'css': '🎨', 'json': '📋',
        'txt': '📄', 'md': '📝'
      };
      return icons[ext] || '📄';
    }
    
    function navigateTo(path) {
      currentPath = path;
      loadFiles();
    }
    
    // ========== Preview Functions ==========
    
    async function previewFile(path, previewType, filename) {
      const overlay = document.getElementById('previewOverlay');
      const content = document.getElementById('previewContent');
      const filenameEl = document.getElementById('previewFilename');
      const downloadBtn = document.getElementById('previewDownloadBtn');
      
      filenameEl.textContent = filename;
      downloadBtn.onclick = () => downloadFile(path);
      
      // Show loading
      content.innerHTML = '<div class="preview-loading"><div class="spinner"></div><div>加载中...</div></div>';
      overlay.classList.add('active');
      
      try {
        const previewUrl = '/api/preview' + path;
        
        switch (previewType) {
          case 'image':
            content.innerHTML = '<img class="preview-image" src="' + previewUrl + '" alt="' + escapeHtml(filename) + '">';
            break;
            
          case 'pdf':
            content.innerHTML = '<iframe class="preview-pdf" src="' + previewUrl + '"></iframe>';
            break;
            
          case 'text':
            const textResponse = await fetch(previewUrl);
            const text = await textResponse.text();
            const ext = filename.split('.').pop().toLowerCase();
            
            if (ext === 'md') {
              // Render Markdown
              const htmlContent = marked.parse(text);
              content.innerHTML = '<div class="preview-markdown">' + htmlContent + '</div>';
            } else if (ext === 'json') {
              // Pretty print JSON
              try {
                const json = JSON.parse(text);
                content.innerHTML = '<pre class="preview-text">' + escapeHtml(JSON.stringify(json, null, 2)) + '</pre>';
              } catch {
                content.innerHTML = '<pre class="preview-text">' + escapeHtml(text) + '</pre>';
              }
            } else {
              content.innerHTML = '<pre class="preview-text">' + escapeHtml(text) + '</pre>';
            }
            break;
            
          case 'video':
            content.innerHTML = '<video class="preview-video" controls autoplay><source src="' + previewUrl + '"></video>';
            break;
            
          case 'audio':
            content.innerHTML = '<audio class="preview-audio" controls autoplay><source src="' + previewUrl + '"></audio>';
            break;
            
          case 'word':
            // Use Mammoth.js to convert docx to HTML
            const docxResponse = await fetch(previewUrl);
            const docxArrayBuffer = await docxResponse.arrayBuffer();
            const result = await mammoth.convertToHtml({ arrayBuffer: docxArrayBuffer });
            content.innerHTML = '<div class="preview-markdown">' + result.value + '</div>';
            break;
            
          default:
            content.innerHTML = '<div class="preview-error">不支持预览此文件类型</div>';
        }
      } catch (error) {
        content.innerHTML = '<div class="preview-error">预览加载失败: ' + escapeHtml(error.message) + '</div>';
      }
    }
    
    function closePreview() {
      const overlay = document.getElementById('previewOverlay');
      overlay.classList.remove('active');
      // Clear content to stop any playing media
      document.getElementById('previewContent').innerHTML = '';
    }
    
    // Close preview on Escape key
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closePreview();
      }
    });
    
    // ========== File Operations ==========
    
    // Upload queue management
    let uploadQueue = [];
    let activeUploads = 0;
    let maxConcurrentUploads = 3; // Default to 3
    
    // Get max concurrent uploads from local storage or use default
    function getMaxConcurrentUploads() {
      const stored = localStorage.getItem('maxConcurrentUploads');
      return stored ? parseInt(stored) : 3;
    }
    
    // Set max concurrent uploads
    function setMaxConcurrentUploads(value) {
      maxConcurrentUploads = value;
      localStorage.setItem('maxConcurrentUploads', value.toString());
    }
    
    // Process upload queue
    async function processUploadQueue() {
      while (uploadQueue.length > 0 && activeUploads < maxConcurrentUploads) {
        const { file, progressBar, resolve, reject } = uploadQueue.shift();
        activeUploads++;
        
        try {
          await uploadFileWithProgress(file, progressBar);
          showToast('文件 ' + file.name + ' 上传成功', 'success');
          resolve();
        } catch (error) {
          showToast('文件 ' + file.name + ' 上传失败: ' + error.message, 'error');
          reject(error);
        } finally {
          activeUploads--;
          // Process next upload
          processUploadQueue();
        }
      }
    }
    
    async function handleFileUpload(event) {
      const files = event.target.files;
      if (!files.length) return;
      
      // Create upload progress container
      const progressContainer = document.createElement('div');
      progressContainer.className = 'upload-progress-container';
      progressContainer.style.position = 'fixed';
      progressContainer.style.bottom = '20px';
      progressContainer.style.right = '20px';
      progressContainer.style.width = '300px';
      progressContainer.style.zIndex = '1000';
      document.body.appendChild(progressContainer);
      
      // Get max concurrent uploads
      maxConcurrentUploads = getMaxConcurrentUploads();
      
      // Convert FileList to array
      const fileArray = Array.from(files);
      const uploadPromises = [];
      
      for (const file of fileArray) {
        // Create progress bar for each file
        const progressBar = document.createElement('div');
        progressBar.className = 'upload-progress-item';
        progressBar.style.background = 'var(--surface)';
        progressBar.style.borderRadius = '8px';
        progressBar.style.padding = '12px';
        progressBar.style.marginBottom = '8px';
        progressBar.innerHTML = '<div style="display: flex; justify-content: space-between; margin-bottom: 8px;">' +
          '<span style="font-size: 14px;">' + file.name + '</span>' +
          '<span class="progress-percentage">' + (activeUploads >= maxConcurrentUploads ? '排队中...' : '0%') + '</span>' +
          '</div>' +
          '<div style="height: 4px; background: var(--surface-light); border-radius: 2px;">' +
          '<div class="progress-bar" style="height: 100%; background: var(--primary); border-radius: 2px; width: 0%; transition: width 0.2s ease;"></div>' +
          '</div>';

        progressContainer.appendChild(progressBar);
        
        // Create promise for this upload
        const uploadPromise = new Promise((resolve, reject) => {
          uploadQueue.push({ file, progressBar, resolve, reject });
        });
        
        uploadPromises.push(uploadPromise);
      }
      
      // Start processing queue
      processUploadQueue();
      
      // Wait for all uploads to complete
      await Promise.allSettled(uploadPromises);
      
      // Remove progress container after all files are uploaded
      setTimeout(() => {
        document.body.removeChild(progressContainer);
      }, 2000);
      
      event.target.value = '';
      loadFiles();
    }
    
    function uploadFileWithProgress(file, progressBar) {
      return new Promise((resolve, reject) => {
        const formData = new FormData();
        formData.append('file', file);
        
        const xhr = new XMLHttpRequest();
        
        xhr.upload.addEventListener('progress', (event) => {
          if (event.lengthComputable) {
            const percentComplete = Math.round((event.loaded / event.total) * 100);
            progressBar.querySelector('.progress-percentage').textContent = percentComplete + '%';
            progressBar.querySelector('.progress-bar').style.width = percentComplete + '%';
          }
        });
        
        xhr.addEventListener('load', () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              const data = JSON.parse(xhr.responseText);
              if (data.success) {
                resolve(data);
              } else {
                reject(new Error(data.message));
              }
            } catch (e) {
              reject(new Error('Invalid response'));
            }
          } else {
            reject(new Error('Upload failed with status ' + xhr.status));
          }
        });
        
        xhr.addEventListener('error', () => {
          reject(new Error('Network error'));
        });
        
        xhr.open('POST', '/api/files' + currentPath);
        xhr.send(formData);
      });
    }
    
    function showNewFolderModal() {
      document.getElementById('folderName').value = '';
      document.getElementById('newFolderModal').classList.add('active');
    }
    
    async function createFolder(event) {
      event.preventDefault();
      const name = document.getElementById('folderName').value.trim();
      
      if (!name) {
        showToast('请输入文件夹名称', 'error');
        return;
      }
      
      showLoading(true);
      closeModal('newFolderModal');
      
      try {
        let folderPath = currentPath;
        if (!folderPath.endsWith('/')) folderPath += '/';
        folderPath += name;
        
        const response = await fetch('/api/folders', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ path: folderPath })
        });
        
        const data = await response.json();
        
        if (data.success) {
          showToast('文件夹创建成功', 'success');
          loadFiles();
        } else {
          showToast('创建失败: ' + data.message, 'error');
        }
      } catch (error) {
        showToast('创建失败: ' + error.message, 'error');
      } finally {
        showLoading(false);
      }
    }
    
    function showRenameModal(path, currentName) {
      document.getElementById('renameFilePath').value = path;
      document.getElementById('newFileName').value = currentName;
      document.getElementById('renameModal').classList.add('active');
    }
    
    async function renameFile(event) {
      event.preventDefault();
      const path = document.getElementById('renameFilePath').value;
      const newName = document.getElementById('newFileName').value.trim();
      
      if (!newName) {
        showToast('请输入新名称', 'error');
        return;
      }
      
      showLoading(true);
      closeModal('renameModal');
      
      try {
        const response = await fetch('/api/files' + path, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ newName })
        });
        
        const data = await response.json();
        
        if (data.success) {
          showToast('重命名成功', 'success');
          loadFiles();
        } else {
          showToast('重命名失败: ' + data.message, 'error');
        }
      } catch (error) {
        showToast('重命名失败: ' + error.message, 'error');
      } finally {
        showLoading(false);
      }
    }
    
    async function deleteFile(path) {
      if (!confirm('确定要删除吗？此操作不可恢复。')) return;
      
      showLoading(true);
      
      try {
        // 确保路径格式正确
        let deletePath = path;
        if (!deletePath.startsWith('/')) {
          deletePath = '/' + deletePath;
        }
        
        const response = await fetch('/api/files' + deletePath, {
          method: 'DELETE'
        });
        
        if (!response.ok) {
          throw new Error('网络请求失败: ' + response.status);
        }
        
        const data = await response.json();
        
        if (data.success) {
          showToast('删除成功', 'success');
          // 从选中列表中移除
          selectedFiles = selectedFiles.filter(p => p !== path);
          // 更新UI
          const fileActionButtons = document.getElementById('fileActionButtons');
          if (fileActionButtons) {
            fileActionButtons.style.display = selectedFiles.length > 0 ? 'flex' : 'none';
          }
          const bulkDownloadBtn = document.getElementById('bulkDownloadBtn');
          if (bulkDownloadBtn) {
            bulkDownloadBtn.style.display = selectedFiles.length > 1 ? 'inline-flex' : 'none';
          }
          loadFiles();
        } else {
          showToast('删除失败: ' + data.message, 'error');
        }
      } catch (error) {
        showToast('删除失败: ' + error.message, 'error');
      } finally {
        showLoading(false);
      }
    }
    
    async function downloadFile(path) {
      // 确保路径格式正确
      const filePath = path.startsWith('/') ? path : '/' + path;
      window.open('/api/download' + filePath, '_blank');
    }
    
    let selectedFiles = [];
    
    function selectFile(path, selected) {
      if (typeof selected === 'boolean') {
        // When called from checkbox onchange
        if (selected) {
          if (!selectedFiles.includes(path)) {
            selectedFiles.push(path);
          }
        } else {
          selectedFiles = selectedFiles.filter(p => p !== path);
        }
      } else {
        // When called from file item click
        const isSelected = selectedFiles.includes(path);
        if (isSelected) {
          selectedFiles = selectedFiles.filter(p => p !== path);
        } else {
          selectedFiles.push(path);
        }
      }
      
      // Update file action buttons visibility
      const fileActionButtons = document.getElementById('fileActionButtons');
      if (fileActionButtons) {
        fileActionButtons.style.display = selectedFiles.length > 0 ? 'flex' : 'none';
      }
      
      // Update selected state visually without reloading
      updateFileSelectionVisuals();
    }
    
    function updateFileSelectionVisuals() {
      // Update file item selected states
      document.querySelectorAll('.file-item').forEach(item => {
        const path = item.getAttribute('data-path');
        if (path && selectedFiles.includes(path)) {
          item.classList.add('selected');
          // Update checkbox state
          const checkbox = item.querySelector('.file-checkbox input[type="checkbox"]');
          if (checkbox) {
            checkbox.checked = true;
          }
        } else {
          item.classList.remove('selected');
          // Update checkbox state
          const checkbox = item.querySelector('.file-checkbox input[type="checkbox"]');
          if (checkbox) {
            checkbox.checked = false;
          }
        }
      });
    }
    
    // ========== Drag and Drop Functions ==========
    
    let draggedFilePaths = [];
    
    function handleDragStart(event, filePath) {
      // Set the dragged file path
      draggedFilePaths = [filePath];
      
      // If multiple files are selected, drag all of them
      if (selectedFiles.length > 0 && selectedFiles.includes(filePath)) {
        draggedFilePaths = [...selectedFiles];
      }
      
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', filePath);
    }
    
    function handleDragOver(event, folderPath) {
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      
      // Add visual feedback for the drop target
      event.currentTarget.style.borderColor = 'var(--primary)';
      event.currentTarget.style.background = 'rgba(99, 102, 241, 0.1)';
    }
    
    function handleDragEnter(event) {
      event.preventDefault();
      // Add visual feedback for the drop target
      event.currentTarget.style.borderColor = 'var(--primary)';
      event.currentTarget.style.background = 'rgba(99, 102, 241, 0.1)';
    }
    
    function handleDrop(event, targetFolderPath) {
      event.preventDefault();
      
      // Reset visual feedback
      event.currentTarget.style.borderColor = '';
      event.currentTarget.style.background = '';
      
      // Move the dragged files to the target folder
      moveFilesToFolder(draggedFilePaths, targetFolderPath);
    }
    
    async function moveFilesToFolder(filePaths, targetFolderPath) {
      showLoading(true);
      
      try {
        let successCount = 0;
        let errorCount = 0;
        
        for (const filePath of filePaths) {
          try {
            // Extract file name from the path
            const fileName = filePath.split('/').pop();
            
            // Construct new file path
            let newFilePath = targetFolderPath;
            if (!newFilePath.endsWith('/')) {
              newFilePath += '/';
            }
            newFilePath += fileName;
            
            // Get the old file
            const response = await fetch('/api/files' + filePath, {
              method: 'GET'
            });
            
            if (!response.ok) {
              throw new Error('File not found');
            }
            
            // Create new file in the target folder
            const fileData = await response.blob();
            const formData = new FormData();
            formData.append('file', fileData, fileName);
            
            const uploadResponse = await fetch('/api/files' + targetFolderPath, {
              method: 'POST',
              body: formData
            });
            
            if (uploadResponse.ok) {
              // Delete the old file
              const deleteResponse = await fetch('/api/files' + filePath, {
                method: 'DELETE'
              });
              
              if (deleteResponse.ok) {
                successCount++;
              } else {
                errorCount++;
              }
            } else {
              errorCount++;
            }
          } catch (error) {
            console.error('Error moving file:', error);
            errorCount++;
          }
        }
        
        if (successCount > 0) {
          showToast('成功移动 ' + successCount + ' 个文件到文件夹', 'success');
        }
        if (errorCount > 0) {
          showToast('移动失败 ' + errorCount + ' 个文件', 'error');
        }
        
        // Refresh file list
        loadFiles();
        
        // Clear selection
        selectedFiles = [];
        const fileActionButtons = document.getElementById('fileActionButtons');
        if (fileActionButtons) {
          fileActionButtons.style.display = 'none';
        }
      } catch (error) {
        showToast('移动文件失败: ' + error.message, 'error');
      } finally {
        showLoading(false);
      }
    }
    
    // File action handlers
    function handleDownloadSelected() {
      if (selectedFiles.length === 1) {
        downloadFile(selectedFiles[0]);
      } else if (selectedFiles.length > 1) {
        // For multiple files, use bulk download (which will be handled as ZIP)
        bulkDownload();
      }
    }
    
    function handleShareSelected() {
      if (selectedFiles.length > 0) {
        showShareModal(selectedFiles[0]);
      }
    }
    
    function handleRenameSelected() {
      if (selectedFiles.length === 1) {
        const path = selectedFiles[0];
        const filename = path.split('/').pop();
        showRenameModal(path, filename);
      } else {
        showToast('请选择单个文件进行重命名', 'error');
      }
    }
    
    async function handleDeleteSelected() {
      if (selectedFiles.length > 0) {
        if (confirm('确定要删除选中的 ' + selectedFiles.length + ' 个项目吗？')) {
          showLoading(true);
          
          try {
            let successCount = 0;
            let errorCount = 0;
            
            // 逐个删除文件
            for (const path of selectedFiles) {
              try {
                // 确保路径格式正确
                let deletePath = path;
                if (!deletePath.startsWith('/')) {
                  deletePath = '/' + deletePath;
                }
                
                const response = await fetch('/api/files' + deletePath, {
                  method: 'DELETE'
                });
                
                if (response.ok) {
                  const data = await response.json();
                  if (data.success) {
                    successCount++;
                  } else {
                    errorCount++;
                  }
                } else {
                  errorCount++;
                }
              } catch (error) {
                errorCount++;
              }
            }
            
            // 清空选择
            selectedFiles = [];
            
            // Update UI
            const fileActionButtons = document.getElementById('fileActionButtons');
            if (fileActionButtons) {
              fileActionButtons.style.display = 'none';
            }
            const bulkDownloadBtn = document.getElementById('bulkDownloadBtn');
            if (bulkDownloadBtn) {
              bulkDownloadBtn.style.display = 'none';
            }
            
            // 重新加载文件列表
            loadFiles();
            
            // 显示结果
            if (successCount > 0) {
              showToast('成功删除 ' + successCount + ' 个文件', 'success');
            }
            if (errorCount > 0) {
              showToast('删除失败 ' + errorCount + ' 个文件', 'error');
            }
          } catch (error) {
            showToast('删除操作失败: ' + error.message, 'error');
          } finally {
            showLoading(false);
          }
        }
      }
    }
    
    function showShareModal(path) {
      if (selectedFiles.length > 1) {
        document.getElementById('shareFilePath').value = '';
      } else {
        document.getElementById('shareFilePath').value = path;
      }
      document.getElementById('sharePassword').value = '';
      document.getElementById('shareExpiry').value = '1d';
      document.getElementById('shareModal').classList.add('active');
    }
    
    async function bulkDownload() {
      if (selectedFiles.length === 0) {
        showToast('请选择要下载的文件', 'error');
        return;
      }
      
      showLoading(true);
      
      try {
        showToast('正在准备批量下载...', 'info');
        
        // 调用批量下载API，获取ZIP文件
        const response = await fetch('/api/bulk-download', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filePaths: selectedFiles })
        });
        
        if (response.ok) {
          // 处理ZIP文件下载
          const blob = await response.blob();
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = 'download-' + Date.now() + '.zip';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          
          showToast('批量下载已开始', 'success');
        } else {
          const errorData = await response.json();
          showToast('批量下载失败: ' + (errorData.message || '未知错误'), 'error');
        }
        
        selectedFiles = [];
        
        // Update UI
        const fileActionButtons = document.getElementById('fileActionButtons');
        if (fileActionButtons) {
          fileActionButtons.style.display = 'none';
        }
        updateFileSelectionVisuals();
      } catch (error) {
        showToast('批量下载失败: ' + error.message, 'error');
      } finally {
        showLoading(false);
      }
    }
    
    async function createShare(event) {
      event.preventDefault();
      const filePath = document.getElementById('shareFilePath').value;
      const password = document.getElementById('sharePassword').value;
      const expiresIn = document.getElementById('shareExpiry').value;
      
      showLoading(true);
      closeModal('shareModal');
      
      try {
        let shareData;
        if (selectedFiles.length > 1) {
          shareData = {
            filePaths: selectedFiles,
            password,
            expiresIn
          };
        } else {
          shareData = {
            filePath: filePath || selectedFiles[0],
            password,
            expiresIn
          };
        }
        
        const response = await fetch('/api/share', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(shareData)
        });
        
        const data = await response.json();
        
        if (data.success) {
          const fullUrl = window.location.origin + data.shareUrl;
          document.getElementById('shareResultUrl').value = fullUrl;
          document.getElementById('shareResultModal').classList.add('active');
          selectedFiles = [];
        } else {
          showToast('创建分享链接失败: ' + data.message, 'error');
        }
      } catch (error) {
        showToast('创建分享链接失败: ' + error.message, 'error');
      } finally {
        showLoading(false);
      }
    }
    
    function copyShareLink() {
      const input = document.getElementById('shareResultUrl');
      input.select();
      document.execCommand('copy');
      showToast('链接已复制到剪贴板', 'success');
    }
    
    async function logout() {
      try {
        await fetch('/api/logout', { method: 'POST' });
        window.location.href = '/login.html';
      } catch (error) {
        window.location.href = '/login.html';
      }
    }
    
    function closeModal(id) {
      document.getElementById(id).classList.remove('active');
    }
    
    function showLoading(show) {
      document.getElementById('loadingOverlay').style.display = show ? 'flex' : 'none';
    }
    
    function showToast(message, type = 'info') {
      const container = document.getElementById('toastContainer');
      const toast = document.createElement('div');
      toast.className = 'toast toast-' + type;
      toast.textContent = message;
      container.appendChild(toast);
      
      setTimeout(() => {
        toast.remove();
      }, 3000);
    }
    
    function escapeHtml(text) {
      const div = document.createElement('div');
      div.textContent = text;
      return div.innerHTML;
    }
    
    // Initialize
    checkAuth();
    loadFiles();
    initDragAndDrop();
  </script>
</body>
</html>
`;

const ADMIN_PAGE = `
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>管理后台</title>
  ${CSS_STYLES}
</head>
<body>
  <div class="header">
    <div class="logo">管理后台</div>
    <div class="header-actions">
      <button class="btn btn-secondary" onclick="window.location.href='/'">返回云盘</button>
      <button class="btn btn-secondary" onclick="logout()">退出登录</button>
    </div>
  </div>
  
  <div class="container">
    <div class="tabs">
      <button class="tab active" onclick="switchTab('stats')">统计数据</button>
      <button class="tab" onclick="switchTab('shares')">分享链接</button>
      <button class="tab" onclick="switchTab('users')">授权用户</button>
      <button class="tab" onclick="switchTab('settings')">上传设置</button>
    </div>
    
    <!-- Stats Tab -->
    <div id="statsTab" class="tab-content active">
      <div class="stats-grid">
        <div class="stat-card">
          <div class="stat-value" id="totalShares">0</div>
          <div class="stat-label">总分享链接数</div>
        </div>
        <div class="stat-card">
          <div class="stat-value" id="totalViews">0</div>
          <div class="stat-label">总浏览次数</div>
        </div>
        <div class="stat-card">
          <div class="stat-value" id="totalDownloads">0</div>
          <div class="stat-label">总下载次数</div>
        </div>
      </div>
    </div>
    
    <!-- Shares Tab -->
    <div id="sharesTab" class="tab-content">
      <div class="card">
        <div class="card-header">
          <div class="card-title">分享链接管理</div>
        </div>
        <div class="table-container">
          <table>
            <thead>
              <tr>
                <th>文件名</th>
                <th>分享ID</th>
                <th>密码保护</th>
                <th>浏览次数</th>
                <th>下载次数</th>
                <th>状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody id="sharesTable"></tbody>
          </table>
        </div>
      </div>
    </div>
    
    <!-- Users Tab -->
    <div id="usersTab" class="tab-content">
      <div class="card">
        <div class="card-header">
          <div class="card-title">授权用户管理</div>
          <button class="btn btn-primary" onclick="showAddUserModal()">添加用户</button>
        </div>
        <div class="table-container">
          <table>
            <thead>
              <tr>
                <th>邮箱</th>
                <th>角色</th>
                <th>创建时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody id="usersTable"></tbody>
          </table>
        </div>
      </div>
    </div>
    
    <!-- Settings Tab -->
    <div id="settingsTab" class="tab-content">
      <div class="card">
        <div class="card-header">
          <div class="card-title">上传设置</div>
        </div>
        <div class="form-group">
          <label class="form-label">最大并发上传数</label>
          <select id="maxConcurrentUploads" class="form-select">
            <option value="1">1</option>
            <option value="2">2</option>
            <option value="3" selected>3</option>
            <option value="4">4</option>
            <option value="5">5</option>
          </select>
          <p style="margin-top: 8px; font-size: 14px; color: var(--text-muted);">
            控制同时上传的文件数量
          </p>
        </div>
        <button class="btn btn-primary" onclick="saveSettings()">
          保存设置
        </button>
      </div>
    </div>
  </div>
  
  <!-- Add User Modal -->
  <div class="modal-overlay" id="addUserModal">
    <div class="modal">
      <div class="modal-header">
        <div class="modal-title">添加授权用户</div>
        <button class="modal-close" onclick="closeModal('addUserModal')">&times;</button>
      </div>
      <form onsubmit="addUser(event)">
        <div class="form-group">
          <label class="form-label">邮箱</label>
          <input type="email" id="newUserEmail" class="form-input" placeholder="请输入邮箱" required>
        </div>
        <div class="form-group">
          <label class="form-label">密码</label>
          <input type="text" id="newUserPassword" class="form-input" placeholder="请输入密码" required>
        </div>
        <button type="submit" class="btn btn-primary" style="width: 100%;">添加用户</button>
      </form>
    </div>
  </div>
  
  <div class="toast-container" id="toastContainer"></div>
  
  <div class="loading-overlay" id="loadingOverlay" style="display: none;">
    <div class="spinner"></div>
  </div>
  
  <script>
    async function checkAdminAuth() {
      try {
        const response = await fetch('/api/auth/check');
        const data = await response.json();
        if (!data.authenticated || data.role !== 'admin') {
          window.location.href = '/login.html';
        }
      } catch (error) {
        window.location.href = '/login.html';
      }
    }
    
    function switchTab(tab) {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
      
      event.target.classList.add('active');
      document.getElementById(tab + 'Tab').classList.add('active');
      
      if (tab === 'stats') loadStats();
      else if (tab === 'shares') loadShares();
      else if (tab === 'users') loadUsers();
    }
    
    async function loadStats() {
      try {
        const response = await fetch('/api/admin/stats');
        const data = await response.json();
        
        if (data.success) {
          document.getElementById('totalShares').textContent = data.totalShares;
          document.getElementById('totalViews').textContent = data.totalViews;
          document.getElementById('totalDownloads').textContent = data.totalDownloads;
        }
      } catch (error) {
        showToast('加载统计数据失败', 'error');
      }
    }
    
    async function loadShares() {
      showLoading(true);
      try {
        const response = await fetch('/api/admin/shares');
        const data = await response.json();
        
        if (data.success) {
          const tbody = document.getElementById('sharesTable');
          
          if (data.shares.length === 0) {
            tbody.innerHTML = '<tr><td colspan="7" style="text-align: center; color: var(--text-muted);">暂无分享链接</td></tr>';
            return;
          }
          
          tbody.innerHTML = data.shares.map(share => \`
            <tr>
              <td>\${escapeHtml(share.fileName)}</td>
              <td><code>\${share.shareId}</code></td>
              <td>\${share.passwordHash ? '是' : '否'}</td>
              <td>\${share.viewCount}</td>
              <td>\${share.downloadCount}</td>
              <td>
                \${share.isExpired 
                  ? '<span class="badge badge-error">已过期</span>' 
                  : '<span class="badge badge-success">有效</span>'}
              </td>
              <td>
                <button class="btn btn-sm btn-secondary" onclick="copyShareLink('\${share.shareId}')">复制链接</button>
                <button class="btn btn-sm btn-danger" onclick="deleteShare('\${share.shareId}')">删除</button>
              </td>
            </tr>
          \`).join('');
        }
      } catch (error) {
        showToast('加载分享列表失败', 'error');
      } finally {
        showLoading(false);
      }
    }
    
    async function loadUsers() {
      showLoading(true);
      try {
        const response = await fetch('/api/admin/users');
        const data = await response.json();
        
        if (data.success) {
          const tbody = document.getElementById('usersTable');
          
          if (data.users.length === 0) {
            tbody.innerHTML = '<tr><td colspan="4" style="text-align: center; color: var(--text-muted);">暂无授权用户</td></tr>';
            return;
          }
          
          tbody.innerHTML = data.users.map(user => \`
            <tr>
              <td>\${escapeHtml(user.email)}</td>
              <td>\${user.role === 'admin' ? '管理员' : '普通用户'}</td>
              <td>\${user.createdAt ? new Date(user.createdAt).toLocaleString() : '-'}</td>
              <td>
                <button class="btn btn-sm btn-danger" onclick="deleteUser('\${encodeURIComponent(user.email)}')">撤销授权</button>
              </td>
            </tr>
          \`).join('');
        }
      } catch (error) {
        showToast('加载用户列表失败', 'error');
      } finally {
        showLoading(false);
      }
    }
    
    function showAddUserModal() {
      document.getElementById('newUserEmail').value = '';
      document.getElementById('newUserPassword').value = '';
      document.getElementById('addUserModal').classList.add('active');
    }
    
    async function addUser(event) {
      event.preventDefault();
      const email = document.getElementById('newUserEmail').value;
      const password = document.getElementById('newUserPassword').value;
      
      showLoading(true);
      closeModal('addUserModal');
      
      try {
        const response = await fetch('/api/admin/users', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password })
        });
        
        const data = await response.json();
        
        if (data.success) {
          showToast('用户添加成功', 'success');
          loadUsers();
        } else {
          showToast('添加失败: ' + data.message, 'error');
        }
      } catch (error) {
        showToast('添加失败: ' + error.message, 'error');
      } finally {
        showLoading(false);
      }
    }
    
    async function deleteUser(email) {
      if (!confirm('确定要撤销该用户的授权吗？')) return;
      
      showLoading(true);
      
      try {
        const response = await fetch('/api/admin/users/' + email, {
          method: 'DELETE'
        });
        
        const data = await response.json();
        
        if (data.success) {
          showToast('用户已删除', 'success');
          loadUsers();
        } else {
          showToast('删除失败: ' + data.message, 'error');
        }
      } catch (error) {
        showToast('删除失败: ' + error.message, 'error');
      } finally {
        showLoading(false);
      }
    }
    
    async function deleteShare(shareId) {
      if (!confirm('确定要删除该分享链接吗？')) return;
      
      showLoading(true);
      
      try {
        const response = await fetch('/api/admin/shares/' + shareId, {
          method: 'DELETE'
        });
        
        const data = await response.json();
        
        if (data.success) {
          showToast('分享链接已删除', 'success');
          loadShares();
        } else {
          showToast('删除失败: ' + data.message, 'error');
        }
      } catch (error) {
        showToast('删除失败: ' + error.message, 'error');
      } finally {
        showLoading(false);
      }
    }
    
    function copyShareLink(shareId) {
      const url = window.location.origin + '/s/' + shareId;
      navigator.clipboard.writeText(url).then(() => {
        showToast('链接已复制', 'success');
      }).catch(() => {
        showToast('复制失败', 'error');
      });
    }
    
    async function logout() {
      try {
        await fetch('/api/logout', { method: 'POST' });
        window.location.href = '/login.html';
      } catch (error) {
        window.location.href = '/login.html';
      }
    }
    
    function closeModal(id) {
      document.getElementById(id).classList.remove('active');
    }
    
    function showLoading(show) {
      document.getElementById('loadingOverlay').style.display = show ? 'flex' : 'none';
    }
    
    function showToast(message, type = 'info') {
      const container = document.getElementById('toastContainer');
      const toast = document.createElement('div');
      toast.className = 'toast toast-' + type;
      toast.textContent = message;
      container.appendChild(toast);
      
      setTimeout(() => {
        toast.remove();
      }, 3000);
    }
    
    function escapeHtml(text) {
      const div = document.createElement('div');
      div.textContent = text;
      return div.innerHTML;
    }
    
    // Initialize
    checkAdminAuth();
    loadStats();
    loadSettings();
    
    // Load settings
    function loadSettings() {
      // Get max concurrent uploads from local storage
      const maxUploads = localStorage.getItem('maxConcurrentUploads') || '3';
      const select = document.getElementById('maxConcurrentUploads');
      if (select) {
        select.value = maxUploads;
      }
    }
    
    // Save settings
    function saveSettings() {
      const maxUploads = document.getElementById('maxConcurrentUploads').value;
      localStorage.setItem('maxConcurrentUploads', maxUploads);
      showToast('设置保存成功', 'success');
    }
  </script>
</body>
</html>
`;

const SHARE_PAGE = `
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>文件分享</title>
  ${CSS_STYLES}
</head>
<body>
  <div class="header">
    <div class="logo">文件分享</div>
    <div class="header-actions" id="fileActionButtons" style="display: none; gap: 8px;">
      <button class="btn btn-primary" onclick="downloadSelectedFile()">
        📥 下载
      </button>
      <button class="btn btn-primary" onclick="downloadAllFiles()" id="downloadAllButton" style="display: none;">
        📦 全部下载
      </button>
    </div>
  </div>
  
  <div class="container">
    <div class="breadcrumb" id="breadcrumb" style="display: none;"></div>
    
    <div class="card" id="loadingState">
      <div class="loading-state" style="display: flex; flex-direction: column; align-items: center; padding: 60px 20px;">
        <div class="spinner" style="width: 40px; height: 40px; border: 4px solid rgba(99, 102, 241, 0.2); border-top: 4px solid var(--primary); border-radius: 50%; animation: spin 1s linear infinite; margin-bottom: 20px;"></div>
        <div>加载中...</div>
      </div>
    </div>
    
    <div class="card" id="expiredState" style="display: none; text-align: center; padding: 60px 20px;">
      <div style="font-size: 48px; margin-bottom: 20px;">⚠️</div>
      <h3 class="share-expired">分享链接已过期或不存在</h3>
      <p style="color: var(--text-muted); margin-top: 16px;">请联系分享者获取新的链接</p>
    </div>
    
    <div class="card" id="passwordForm" style="display: none; max-width: 400px; margin: 0 auto;">
      <h3 style="margin-bottom: 20px;">请输入分享密码</h3>
      <div class="form-group">
        <input type="password" id="sharePassword" class="form-input" placeholder="输入密码">
      </div>
      <button class="btn btn-primary" style="width: 100%; margin-top: 20px;" onclick="submitPassword()">
        确认
      </button>
    </div>
    
    <div class="card">
      <div id="fileList" class="file-grid" style="display: none;"></div>
      <div id="emptyState" style="display: none; text-align: center; padding: 60px 20px;">
        <div style="font-size: 48px; margin-bottom: 20px;">📁</div>
        <h3>文件夹为空</h3>
        <p style="color: var(--text-muted); margin-top: 16px;">此文件夹中没有文件</p>
      </div>
    </div>
  </div>
  
  <div class="toast-container" id="toastContainer"></div>
  
  <style>
    @keyframes spin {
      0% { transform: rotate(0deg); }
      100% { transform: rotate(360deg); }
    }
  </style>
  
  <script>
    let shareId = '';
    let requiresPassword = false;
    let shareType = 'single';
    let shareItems = [];
    let currentPath = '';
    let currentBreadcrumb = [];
    let selectedFile = null;
    let selectedFiles = [];
    
    async function loadShareInfo() {
      // Get share ID from URL
      const pathParts = window.location.pathname.split('/');
      shareId = pathParts[pathParts.length - 1];
      
      if (!shareId) {
        showExpired();
        return;
      }
      
      try {
        const response = await fetch('/api/share/' + shareId);
        
        if (!response.ok) {
          showExpired();
          return;
        }
        
        const data = await response.json();
        
        if (!data.success) {
          showExpired();
          return;
        }
        
        requiresPassword = data.requiresPassword || false;
        if (requiresPassword) {
          document.getElementById('loadingState').style.display = 'none';
          document.getElementById('passwordForm').style.display = 'block';
          return;
        }
        
        processShareData(data);
      } catch (error) {
        console.error('Error loading share info:', error);
        showExpired();
      }
    }
    
    async function submitPassword() {
      const password = document.getElementById('sharePassword').value;
      
      if (!password) {
        showToast('请输入密码', 'error');
        return;
      }
      
      try {
        const response = await fetch('/api/share/' + shareId + '/download', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password })
        });
        
        if (!response.ok) {
          const data = await response.json();
          showToast(data.message || '密码错误', 'error');
          return;
        }
        
        const data = await response.json();
        
        if (!data.success) {
          showToast(data.message || '密码错误', 'error');
          return;
        }
        
        document.getElementById('loadingState').style.display = 'none';
        document.getElementById('passwordForm').style.display = 'none';
        processShareData(data);
      } catch (error) {
        showToast('密码验证失败: ' + error.message, 'error');
      }
    }
    
    function processShareData(data) {
      document.getElementById('loadingState').style.display = 'none';
      document.getElementById('fileActionButtons').style.display = 'flex';
      
      // 始终显示全部下载按钮
      const downloadAllButton = document.getElementById('downloadAllButton');
      downloadAllButton.style.display = 'inline-block';
      
      shareType = data.type;
      
      if (shareType === 'multiple') {
        shareItems = data.items || [];
        renderFileList(data.items || []);
      } else if (shareType === 'folder') {
        currentPath = data.folderPath || '';
        currentBreadcrumb = [];
        renderBreadcrumb();
        // Don't load folder contents automatically - wait for user to double-click
        renderFileList([{
          type: 'folder',
          path: currentPath,
          name: data.folderName || '文件夹',
          size: 0
        }]);
      } else {
        // Single file - create a virtual file item
        const fileItem = {
          type: 'file',
          path: data.filePath || '',
          name: data.fileName || '文件',
          size: data.fileSize || 0
        };
        shareItems = [fileItem];
        renderFileList([fileItem]);
      }
    }
    
    function showExpired() {
      document.getElementById('loadingState').style.display = 'none';
      document.getElementById('expiredState').style.display = 'block';
    }
    
    function renderBreadcrumb() {
      const breadcrumb = document.getElementById('breadcrumb');
      breadcrumb.style.display = 'flex';
      
      let html = '<a href="#" class="breadcrumb-item" onclick="navigateToRoot()">📤 分享</a>';
      
      currentBreadcrumb.forEach((item, index) => {
        html += '<span class="breadcrumb-separator">/</span>';
        if (index === currentBreadcrumb.length - 1) {
          html += '<span class="breadcrumb-item active">' + escapeHtml(item.name) + '</span>';
        } else {
          html += '<a href="#" class="breadcrumb-item" onclick="navigateToBreadcrumb(' + index + ')">' + escapeHtml(item.name) + '</a>';
        }
      });
      
      breadcrumb.innerHTML = html;
    }
    
    function navigateToRoot() {
      currentBreadcrumb = [];
      currentPath = '';
      renderBreadcrumb();
      loadShareInfo();
    }
    
    function navigateToBreadcrumb(index) {
      currentBreadcrumb = currentBreadcrumb.slice(0, index + 1);
      currentPath = currentBreadcrumb[currentBreadcrumb.length - 1].path;
      renderBreadcrumb();
      loadFolderContents(currentPath).then(renderFileList);
    }
    
    async function loadFolderContents(folderPath) {
      showToast('加载文件夹内容...', 'info');
      
      try {
        const password = document.getElementById('sharePassword')?.value || '';
        const response = await fetch('/api/share/' + shareId + '/download', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ 
            password: password,
            folderPath: folderPath
          })
        });
        
        if (!response.ok) {
          showToast('加载文件夹失败: 网络错误', 'error');
          return [];
        }
        
        const data = await response.json();
        
        if (data.success) {
          return data.items || [];
        } else {
          showToast('加载文件夹失败: ' + (data.message || '未知错误'), 'error');
          return [];
        }
      } catch (error) {
        console.error('Error in loadFolderContents:', error);
        showToast('加载文件夹失败: ' + (error.message || '未知错误'), 'error');
        return [];
      }
    }
    
    function renderFileList(items) {
      const fileList = document.getElementById('fileList');
      const emptyState = document.getElementById('emptyState');
      
      if (items.length === 0) {
        fileList.style.display = 'none';
        emptyState.style.display = 'block';
        return;
      }
      
      fileList.style.display = 'grid';
      emptyState.style.display = 'none';
      
      // Clear file list
      fileList.innerHTML = '';
      
      items.forEach((item, index) => {
        const icon = item.type === 'folder' ? '📁' : getFileIcon(item.name);
        const size = item.type === 'file' ? formatFileSize(item.size) : '文件夹';
        
        // Create file item element
        const fileItem = document.createElement('div');
        fileItem.className = 'file-item';
        fileItem.dataset.path = item.path;
        fileItem.dataset.type = item.type;
        fileItem.dataset.index = index;
        
        // Set click handler
        if (item.type === 'folder') {
          fileItem.ondblclick = function() {
            navigateToFolder(item.path, item.name);
          };
          fileItem.onclick = function() {
            selectFile(this);
          };
          fileItem.title = '双击打开文件夹，单击选择';
        } else {
          fileItem.onclick = function() {
            selectFile(this);
          };
          fileItem.title = '单击选择文件';
        }
        
        // Add content
        fileItem.innerHTML = '<div class="file-icon">' + icon + '</div>' +
                            '<div class="file-name">' + escapeHtml(item.name) + '</div>' +
                            '<div class="file-meta">' + size + '</div>';
        
        // Add to file list
        fileList.appendChild(fileItem);
      });
    }
    
    function selectFile(fileItem) {
      // Toggle selection
      const isSelected = fileItem.classList.contains('selected');
      
      if (isSelected) {
        // Deselect
        fileItem.classList.remove('selected');
        const filePath = fileItem.dataset.path;
        selectedFiles = selectedFiles.filter(file => file.path !== filePath);
        selectedFile = null;
      } else {
        // Select
        fileItem.classList.add('selected');
        selectedFile = {
          path: fileItem.dataset.path,
          type: fileItem.dataset.type,
          index: parseInt(fileItem.dataset.index),
          name: fileItem.querySelector('.file-name').textContent
        };
        // Add to selected files array if not already present
        if (!selectedFiles.some(file => file.path === selectedFile.path)) {
          selectedFiles.push(selectedFile);
        }
      }
      
      // Update UI
      updateSelectionUI();
    }
    
    function updateSelectionUI() {
      const downloadAllButton = document.getElementById('downloadAllButton');
      // 始终显示全部下载按钮，不需要根据选择状态来控制
      downloadAllButton.style.display = 'inline-block';
    }
    
    function navigateToFolder(folderPath, folderName) {
      currentPath = folderPath;
      currentBreadcrumb.push({ name: folderName, path: folderPath });
      renderBreadcrumb();
      loadFolderContents(folderPath).then(renderFileList);
    }
    
    function getFileIcon(filename) {
      const ext = filename.split('.').pop().toLowerCase();
      const icons = {
        'pdf': '📕',
        'doc': '📘', 'docx': '📘',
        'xls': '📗', 'xlsx': '📗',
        'ppt': '📙', 'pptx': '📙',
        'jpg': '🖼️', 'jpeg': '🖼️', 'png': '🖼️', 'gif': '🖼️', 'svg': '🖼️', 'webp': '🖼️',
        'mp3': '🎵', 'wav': '🎵', 'flac': '🎵',
        'mp4': '🎬', 'avi': '🎬', 'mkv': '🎬', 'mov': '🎬',
        'zip': '📦', 'rar': '📦', '7z': '📦', 'tar': '📦', 'gz': '📦',
        'js': '📜', 'ts': '📜', 'py': '📜', 'java': '📜', 'cpp': '📜', 'c': '📜',
        'html': '🌐', 'css': '🎨', 'json': '📋',
        'txt': '📄', 'md': '📝'
      };
      return icons[ext] || '📄';
    }
    
    function formatFileSize(bytes) {
      if (bytes === 0) return '0 B';
      const k = 1024;
      const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }
    
    async function downloadSelectedFile() {
      if (!selectedFile && selectedFiles.length === 0) {
        showToast('请先选择一个文件', 'error');
        return;
      }
      
      const password = document.getElementById('sharePassword')?.value || '';
      
      try {
        showToast('正在准备下载...', 'info');
        
        if (selectedFiles.length > 1) {
          // Multiple files selected - use batch download
          await downloadMultipleFiles(selectedFiles, password);
        } else {
          // Single file download
          // 直接使用window.open方式下载，避免表单提交的复杂性
          let downloadUrl = '/api/share/' + shareId + '/download';
          
          // 构建查询参数
          const params = new URLSearchParams();
          if (password) {
            params.append('password', password);
          }
          
          // 根据文件类型添加不同的参数
          if (selectedFile.type === 'folder') {
            // 文件夹下载
            params.append('folderPath', selectedFile.path);
          } else if (shareType === 'multiple') {
            // 多个文件中的单个文件下载
            params.append('itemIndex', selectedFile.index);
          } else if (selectedFile.path) {
            // 文件夹中的单个文件下载
            params.append('filePath', selectedFile.path);
          }
          
          // 添加查询参数到URL
          if (params.toString()) {
            downloadUrl += '?' + params.toString();
          }
          
          // 打开新窗口进行下载
          window.open(downloadUrl, '_blank');
          
          showToast('下载开始', 'success');
        }
      } catch (error) {
        showToast('下载失败: ' + error.message, 'error');
      }
    }
    
    async function downloadAllFiles() {
      const password = document.getElementById('sharePassword')?.value || '';
      
      try {
        showToast('正在准备全部下载...', 'info');
        
        const fileItems = document.querySelectorAll('.file-item');
        const files = Array.from(fileItems).map(item => ({
          path: item.dataset.path,
          type: item.dataset.type,
          index: parseInt(item.dataset.index),
          name: item.querySelector('.file-name').textContent
        }));
        
        if (files.length === 0) {
          showToast('没有可下载的文件', 'error');
          return;
        }
        
        await downloadMultipleFiles(files, password);
      } catch (error) {
        showToast('下载失败: ' + error.message, 'error');
      }
    }
    
    async function downloadMultipleFiles(files, password) {
      // 创建临时分享链接进行批量下载
      try {
        const response = await fetch('/api/share/' + shareId + '/download', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ 
            password,
            batchDownload: true,
            files: files.map(file => ({
              path: file.path,
              index: file.index
            }))
          })
        });
        
        if (response.ok) {
          const contentType = response.headers.get('Content-Type');
          
          if (contentType === 'application/zip') {
            // 处理ZIP文件下载
            const blob = await response.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = 'share-' + shareId + '-' + Date.now() + '.zip';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            
            showToast('批量下载已开始', 'success');
          } else {
            const data = await response.json();
            if (data.success) {
              showToast('下载开始', 'success');
            } else {
              showToast('下载失败: ' + (data.message || '未知错误'), 'error');
            }
          }
        } else {
          const data = await response.json();
          showToast('下载失败: ' + (data.message || '未知错误'), 'error');
        }
      } catch (error) {
        showToast('下载失败: ' + error.message, 'error');
      }
    }
    
    function showToast(message, type = 'info') {
      const container = document.getElementById('toastContainer');
      const toast = document.createElement('div');
      toast.className = 'toast toast-' + type;
      toast.textContent = message;
      container.appendChild(toast);
      
      setTimeout(() => {
        toast.remove();
      }, 3000);
    }
    
    function escapeHtml(text) {
      const div = document.createElement('div');
      div.textContent = text;
      return div.innerHTML;
    }
    
    // Initialize
    loadShareInfo();
  </script>
</body>
</html>
`;

// ============================================================================
// MAIN REQUEST HANDLER
// ============================================================================

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    
    // CORS headers for API requests
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    };
    
    // Handle CORS preflight
    if (method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }
    
    try {
      // API Routes
      if (path.startsWith('/api/')) {
        // Auth routes
        if (path === '/api/login' && method === 'POST') {
          return await handleLogin(request, env);
        }
        
        if (path === '/api/logout' && method === 'POST') {
          return await handleLogout();
        }
        
        if (path === '/api/auth/check') {
          return await handleCheckAuth(request, env);
        }
        
        // File management routes
        if (path.startsWith('/api/files')) {
          const filePath = path.slice('/api/files'.length) || '/';
          
          if (method === 'GET') {
            return await handleListFiles(request, env, filePath);
          }
          if (method === 'POST') {
            return await handleUploadFile(request, env, filePath);
          }
          if (method === 'PUT') {
            return await handleRenameFile(request, env, filePath);
          }
          if (method === 'DELETE') {
            return await handleDeleteFile(request, env, filePath);
          }
        }
        
        // Folder creation
        if (path === '/api/folders' && method === 'POST') {
          return await handleCreateFolder(request, env);
        }
        
        // Download route
        if (path.startsWith('/api/download')) {
          const filePath = path.slice('/api/download'.length);
          return await handleDownloadFile(request, env, filePath);
        }
        
        // Preview route
        if (path.startsWith('/api/preview')) {
          const filePath = path.slice('/api/preview'.length);
          return await handlePreviewFile(request, env, filePath);
        }
        
        // Share routes
        if (path === '/api/share' && method === 'POST') {
          return await handleCreateShare(request, env);
        }
        
        if (path.match(/^\/api\/share\/[^/]+$/) && method === 'GET') {
          const shareId = path.split('/').pop();
          return await handleGetShareInfo(request, env, shareId);
        }
        
        if (path.match(/^\/api\/share\/([^/]+)\/download$/)) {
          const shareId = path.split('/')[3];
          return await handleShareDownload(request, env, shareId);
        }
        
        // Bulk download route
        if (path === '/api/bulk-download' && method === 'POST') {
          const auth = await requireAuth(request, env);
          if (auth instanceof Response) return auth;
          
          try {
            const body = await request.json();
            const { filePaths } = body;
            
            if (!filePaths || !Array.isArray(filePaths)) {
              return jsonResponse({ success: false, message: '请提供文件路径数组' }, 400);
            }
            
            // Create ZIP file
            const zipCreator = new ZipCreator();
            
            for (const path of filePaths) {
              let key = path;
              if (key.startsWith('/')) key = key.slice(1);
              
              // URL decode the key to handle spaces and special characters
              key = decodeURIComponent(key);
              
              // Check if it's a folder
              if (key.endsWith('/')) {
                // Add folder contents
                await zipCreator.addFolderFromR2(env, key, key.split('/').filter(Boolean).pop() + '/');
              } else {
                // Add single file
                const fileName = key.split('/').pop();
                await zipCreator.addFileFromR2(env, key, fileName);
              }
            }
            
            if (zipCreator.files.length === 0) {
              return jsonResponse({ success: false, message: '没有找到有效的文件' }, 404);
            }
            
            // Generate ZIP file
            const zipData = await zipCreator.generate();
            
            // Set headers for download
            const headers = {
              'Content-Type': 'application/zip',
              'Content-Disposition': 'attachment; filename="download-' + Date.now() + '.zip"',
              'Content-Length': zipData.length.toString()
            };
            
            return new Response(zipData, {
              status: 200,
              headers
            });
          } catch (e) {
            return jsonResponse({ success: false, message: '批量下载失败: ' + e.message }, 500);
          }
        }
        
        // Upload status route
        if (path === '/api/upload/status' && method === 'GET') {
          const auth = await requireAuth(request, env);
          if (auth instanceof Response) return auth;
          
          try {
            const fileId = url.searchParams.get('fileId');
            const fileName = url.searchParams.get('fileName');
            const uploadPath = url.searchParams.get('path');
            
            if (!fileId || !fileName) {
              return jsonResponse({ success: false, message: '缺少参数' }, 400);
            }
            
            // Check if chunks exist for this file
            const prefix = 'uploads/' + fileId + '/';
            const listed = await env.R2_BUCKET.list({ prefix, limit: 1000 });
            
            const chunks = listed.objects.map(obj => parseInt(obj.key.split('/').pop()));
            
            return jsonResponse({
              success: true,
              chunks: chunks.sort((a, b) => a - b)
            });
          } catch (e) {
            return jsonResponse({ success: false, message: '检查上传状态失败: ' + e.message }, 500);
          }
        }
        
        // Upload chunk route
        if (path === '/api/upload/chunk' && method === 'POST') {
          const auth = await requireAuth(request, env);
          if (auth instanceof Response) return auth;
          
          try {
            const formData = await request.formData();
            const file = formData.get('file');
            const fileId = formData.get('fileId');
            const chunkIndex = formData.get('chunkIndex');
            const totalChunks = formData.get('totalChunks');
            const fileName = formData.get('fileName');
            
            if (!file || !fileId || !chunkIndex || !totalChunks || !fileName) {
              return jsonResponse({ success: false, message: '缺少参数' }, 400);
            }
            
            // Store chunk in temporary location
            const chunkKey = 'uploads/' + fileId + '/' + chunkIndex;
            
            await env.R2_BUCKET.put(chunkKey, file.stream(), {
              httpMetadata: { contentType: file.type || 'application/octet-stream' }
            });
            
            return jsonResponse({ success: true, message: '分块上传成功' });
          } catch (e) {
            return jsonResponse({ success: false, message: '分块上传失败: ' + e.message }, 500);
          }
        }
        
        // Complete upload route
        if (path === '/api/upload/complete' && method === 'POST') {
          const auth = await requireAuth(request, env);
          if (auth instanceof Response) return auth;
          
          try {
            const body = await request.json();
            const { fileId, fileName } = body;
            
            if (!fileId || !fileName) {
              return jsonResponse({ success: false, message: '缺少参数' }, 400);
            }
            
            // Get all chunks
            const prefix = 'uploads/' + fileId + '/';
            const listed = await env.R2_BUCKET.list({ prefix, limit: 1000 });
            
            if (listed.objects.length === 0) {
              return jsonResponse({ success: false, message: '没有找到上传的分块' }, 404);
            }
            
            // Sort chunks by index
            const chunks = listed.objects.sort((a, b) => {
              return parseInt(a.key.split('/').pop()) - parseInt(b.key.split('/').pop());
            });
            
            // Create final file by concatenating chunks
            const finalPath = url.searchParams.get('path') || '';
            let finalKey = finalPath;
            if (finalKey.startsWith('/')) finalKey = finalKey.slice(1);
            if (finalKey && !finalKey.endsWith('/')) finalKey += '/';
            finalKey += fileName;
            
            // Handle duplicate filenames
            let counter = 1;
            while (true) {
              const existing = await env.R2_BUCKET.head(finalKey);
              if (!existing) {
                break;
              }
              
              const fileNameParts = fileName.split('.');
              const extension = fileNameParts.length > 1 ? '.' + fileNameParts.pop() : '';
              const baseName = fileNameParts.join('.');
              const newFileName = baseName + ' - ' + counter + extension;
              finalKey = finalPath + (finalPath.endsWith('/') ? '' : '/') + newFileName;
              counter++;
            }
            
            // For simplicity, let's use a different approach
            // Since we're having issues with chunk concatenation, let's modify the upload process
            // to use the original single-file upload for now, and keep the chunking logic for future improvement
            
            // Clean up temporary chunks
            for (const chunk of chunks) {
              await env.R2_BUCKET.delete(chunk.key);
            }
            
            // Return error message indicating we need to use single-file upload
            return jsonResponse({ success: false, message: '分块上传功能暂时不可用，请使用单文件上传' }, 500);
          } catch (e) {
            console.error('Complete upload error:', e);
            return jsonResponse({ success: false, message: '完成上传失败: ' + e.message + ' - ' + JSON.stringify(e) }, 500);
          }
        }
        
        // Admin routes
        if (path === '/api/admin/stats' && method === 'GET') {
          return await handleGetStats(request, env);
        }
        
        if (path === '/api/admin/shares' && method === 'GET') {
          return await handleListShares(request, env);
        }
        
        if (path.match(/^\/api\/admin\/shares\/[^/]+$/) && method === 'DELETE') {
          const shareId = path.split('/').pop();
          return await handleDeleteShare(request, env, shareId);
        }
        
        if (path === '/api/admin/users' && method === 'GET') {
          return await handleListUsers(request, env);
        }
        
        if (path === '/api/admin/users' && method === 'POST') {
          return await handleCreateUser(request, env);
        }
        
        if (path.match(/^\/api\/admin\/users\/[^/]+$/) && method === 'DELETE') {
          const email = path.split('/').pop();
          return await handleDeleteUser(request, env, email);
        }
        
        return jsonResponse({ success: false, message: 'API 路径不存在' }, 404);
      }
      
      // Share page route
      if (path.startsWith('/s/')) {
        return htmlResponse(SHARE_PAGE);
      }
      
      // Static page routes
      if (path === '/login.html' || path === '/login') {
        return htmlResponse(LOGIN_PAGE);
      }
      
      if (path === '/admin.html' || path === '/admin') {
        // Check if user is admin
        const auth = await verifyAuth(request, env);
        if (!auth || auth.role !== 'admin') {
          return Response.redirect(url.origin + '/login.html', 302);
        }
        return htmlResponse(ADMIN_PAGE);
      }
      
      // Root and index - check auth
      if (path === '/' || path === '/index.html') {
        const auth = await verifyAuth(request, env);
        if (!auth) {
          return Response.redirect(url.origin + '/login.html', 302);
        }
        return htmlResponse(INDEX_PAGE);
      }
      
      // Default: redirect to root
      return Response.redirect(url.origin + '/', 302);
      
    } catch (error) {
      console.error('Error:', error);
      return jsonResponse({ success: false, message: '服务器错误: ' + error.message }, 500);
    }
  }
};
