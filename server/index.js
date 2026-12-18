import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import express from 'express'
import { rateLimit } from 'express-rate-limit'
import helmet from 'helmet'
import multer from 'multer'

const serverDirectory = path.dirname(fileURLToPath(import.meta.url))
const projectDirectory = path.resolve(serverDirectory, '..')
const localEnvFile = path.join(projectDirectory, '.env.local')
if (fs.existsSync(localEnvFile)) process.loadEnvFile(localEnvFile)

const port = Number(process.env.API_PORT || 8787)
const isProduction = process.env.NODE_ENV === 'production'
const sessionLifetimeMs = 7 * 24 * 60 * 60 * 1000
const cookieName = 'huddle_session'
const graphVersion = process.env.META_GRAPH_VERSION || 'v27.0'
const appUrl = process.env.APP_URL || 'http://127.0.0.1:5173'
const redirectUri = process.env.META_REDIRECT_URI || `${appUrl}/api/meta/callback`
const dataDirectory = path.join(projectDirectory, 'data')
const databasePath = process.env.DATABASE_PATH
  ? path.resolve(process.env.DATABASE_PATH)
  : path.join(dataDirectory, 'huddle.sqlite')
fs.mkdirSync(path.dirname(databasePath), { recursive: true })
const videoDirectory = path.join(path.dirname(databasePath), 'videos')
const maxVideoSizeBytes = 5_000_000_000
fs.mkdirSync(videoDirectory, { recursive: true })

const db = new Database(databasePath)
db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')
db.exec(`
  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_salt TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS memberships (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('owner', 'admin')),
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS invitations (
    token_hash TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pages (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    team TEXT NOT NULL DEFAULT '',
    voice TEXT NOT NULL DEFAULT '',
    removed_at TEXT,
    meta_page_id TEXT,
    meta_access_token_enc TEXT,
    meta_tasks_json TEXT,
    connected_by TEXT REFERENCES users(id),
    connected_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    caption TEXT NOT NULL DEFAULT '',
    video_name TEXT NOT NULL DEFAULT '',
    video_storage_name TEXT,
    video_size_bytes INTEGER,
    comment TEXT NOT NULL DEFAULT '',
    scheduled_at TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('Draft', 'Scheduled', 'Published', 'Failed')),
    post_url TEXT,
    meta_post_id TEXT,
    publishing_started_at TEXT,
    publish_error TEXT,
    publish_warning TEXT,
    cancelled_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS meta_user_tokens (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    access_token_enc TEXT NOT NULL,
    expires_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS meta_oauth_states (
    state_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS meta_page_candidates (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    meta_page_id TEXT NOT NULL,
    name TEXT NOT NULL,
    access_token_enc TEXT NOT NULL,
    tasks_json TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS posts_workspace_schedule ON posts(workspace_id, scheduled_at);
`)

const pageColumns = new Set(db.pragma('table_info(pages)').map((column) => column.name))
if (!pageColumns.has('removed_at')) db.exec('ALTER TABLE pages ADD COLUMN removed_at TEXT')
if (!pageColumns.has('meta_page_id')) db.exec('ALTER TABLE pages ADD COLUMN meta_page_id TEXT')
if (!pageColumns.has('meta_access_token_enc')) db.exec('ALTER TABLE pages ADD COLUMN meta_access_token_enc TEXT')
if (!pageColumns.has('meta_tasks_json')) db.exec('ALTER TABLE pages ADD COLUMN meta_tasks_json TEXT')
if (!pageColumns.has('connected_by')) db.exec('ALTER TABLE pages ADD COLUMN connected_by TEXT REFERENCES users(id)')
if (!pageColumns.has('connected_at')) db.exec('ALTER TABLE pages ADD COLUMN connected_at TEXT')
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS pages_workspace_meta_id ON pages(workspace_id, meta_page_id) WHERE meta_page_id IS NOT NULL')
const postColumns = new Set(db.pragma('table_info(posts)').map((column) => column.name))
if (!postColumns.has('cancelled_at')) db.exec('ALTER TABLE posts ADD COLUMN cancelled_at TEXT')
if (!postColumns.has('video_storage_name')) db.exec('ALTER TABLE posts ADD COLUMN video_storage_name TEXT')
if (!postColumns.has('video_size_bytes')) db.exec('ALTER TABLE posts ADD COLUMN video_size_bytes INTEGER')
if (!postColumns.has('meta_post_id')) db.exec('ALTER TABLE posts ADD COLUMN meta_post_id TEXT')
if (!postColumns.has('publishing_started_at')) db.exec('ALTER TABLE posts ADD COLUMN publishing_started_at TEXT')
if (!postColumns.has('publish_error')) db.exec('ALTER TABLE posts ADD COLUMN publish_error TEXT')
if (!postColumns.has('publish_warning')) db.exec('ALTER TABLE posts ADD COLUMN publish_warning TEXT')
db.prepare(`
  UPDATE posts SET status = 'Failed',
    publish_error = 'Máy chủ đã dừng trong lúc đăng. Hãy kiểm tra Page trước khi lên lịch lại để tránh đăng trùng.'
  WHERE status = 'Scheduled' AND publishing_started_at IS NOT NULL AND cancelled_at IS NULL
`).run()

const app = express()
app.disable('x-powered-by')
app.set('trust proxy', 'loopback')
const corsOrigins = new Set(
  (process.env.CORS_ORIGIN || appUrl)
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean),
)
app.use((request, response, next) => {
  const requestOrigin = request.headers.origin?.replace(/\/+$/, '')
  if (requestOrigin && corsOrigins.has(requestOrigin)) {
    response.setHeader('Access-Control-Allow-Origin', requestOrigin)
    response.setHeader('Vary', 'Origin')
    response.setHeader('Access-Control-Allow-Credentials', 'true')
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    response.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS')
  }
  if (request.method === 'OPTIONS') {
    return response.status(requestOrigin && corsOrigins.has(requestOrigin) ? 204 : 403).end()
  }
  next()
})
app.use(helmet())
app.use(express.json({ limit: '1mb' }))

class VideoUploadValidationError extends Error {}

const videoUpload = multer({
  storage: multer.diskStorage({
    destination: (_request, _file, callback) => callback(null, videoDirectory),
    filename: (_request, _file, callback) => callback(null, `${crypto.randomUUID()}.mp4`),
  }),
  limits: { fileSize: maxVideoSizeBytes, files: 1, fields: 8, parts: 9, fieldSize: 10_000_000 },
  fileFilter: (_request, file, callback) => {
    const hasMp4Extension = path.extname(file.originalname).toLowerCase() === '.mp4'
    const hasMp4MimeType = file.mimetype === 'video/mp4' || file.mimetype === 'application/octet-stream'
    if (!hasMp4Extension || !hasMp4MimeType) {
      return callback(new VideoUploadValidationError('Chỉ chấp nhận tệp video MP4.'))
    }
    callback(null, true)
  },
})

function receivePostVideo(request, response, next) {
  videoUpload.single('video')(request, response, (error) => {
    if (!error) return next()
    if (error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE') {
      return response.status(413).json({ error: 'Video vượt quá giới hạn 5.000 MB.' })
    }
    if (error instanceof multer.MulterError && error.code === 'LIMIT_UNEXPECTED_FILE') {
      return response.status(400).json({ error: 'Chỉ có thể đính kèm một video cho mỗi bài.' })
    }
    if (error instanceof VideoUploadValidationError) {
      return response.status(400).json({ error: error.message })
    }
    next(error)
  })
}

function isMp4File(filePath) {
  const descriptor = fs.openSync(filePath, 'r')
  try {
    const header = Buffer.alloc(8)
    return fs.readSync(descriptor, header, 0, header.length, 0) === header.length &&
      header.toString('ascii', 4, 8) === 'ftyp'
  } finally {
    fs.closeSync(descriptor)
  }
}

function removeUploadedVideo(request) {
  if (request.file) fs.unlinkSync(request.file.path)
}

function safeVideoDisplayName(originalName) {
  const basename = originalName.replace(/\\/g, '/').split('/').pop() || 'video.mp4'
  return Array.from(basename, (character) => {
    const code = character.charCodeAt(0)
    return code < 32 || '<>:"/\\|?*'.includes(character) ? '_' : character
  }).join('').slice(0, 255)
}

const registerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
})
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
})

function nowIso() {
  return new Date().toISOString()
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex')
}

function getEncryptionKey() {
  const configuredKey = process.env.META_TOKEN_ENCRYPTION_KEY || ''
  const key = /^[\da-f]{64}$/i.test(configuredKey)
    ? Buffer.from(configuredKey, 'hex')
    : Buffer.from(configuredKey, 'base64')
  if (key.length !== 32) throw new Error('META_TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes.')
  return key
}

function encryptToken(token) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv)
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.')
}

function decryptToken(value) {
  const [encodedIv, encodedTag, encodedEncrypted] = value.split('.')
  if (!encodedIv || !encodedTag || !encodedEncrypted) throw new Error('Stored Meta token is malformed.')
  const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), Buffer.from(encodedIv, 'base64url'))
  decipher.setAuthTag(Buffer.from(encodedTag, 'base64url'))
  return Buffer.concat([
    decipher.update(Buffer.from(encodedEncrypted, 'base64url')),
    decipher.final(),
  ]).toString('utf8')
}

function metaConfigStatus() {
  const missing = []
  if (!process.env.META_APP_ID) missing.push('META_APP_ID')
  if (!process.env.META_APP_SECRET) missing.push('META_APP_SECRET')
  try {
    getEncryptionKey()
  } catch {
    missing.push('META_TOKEN_ENCRYPTION_KEY')
  }
  return { configured: missing.length === 0, missing }
}

function graphApiBase() {
  const testGraphUrl = process.env.NODE_ENV === 'test' ? process.env.META_TEST_GRAPH_URL : ''
  return `${(testGraphUrl || 'https://graph.facebook.com').replace(/\/+$/, '')}/${graphVersion}`
}

function graphVideoBase() {
  const testGraphUrl = process.env.NODE_ENV === 'test' ? process.env.META_TEST_GRAPH_URL : ''
  return `${(testGraphUrl || 'https://graph-video.facebook.com').replace(/\/+$/, '')}/${graphVersion}`
}

class MetaGraphApiError extends Error {
  constructor(status, code, subcode, type, metaMessage) {
    super('Meta Graph API request failed.')
    this.name = 'MetaGraphApiError'
    this.status = status
    this.code = code
    this.subcode = subcode
    this.type = type
    this.metaMessage = metaMessage
  }
}

function redactDiagnostic(message) {
  let safeMessage = message
  const appSecret = process.env.META_APP_SECRET
  if (appSecret) safeMessage = safeMessage.split(appSecret).join('[ẩn]')
  return safeMessage.replace(/\b(client_secret|access_token|code)=([^&\s]+)/gi, '$1=[ẩn]')
}

async function graphRequest(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(30_000) })
  const data = await response.json()
  if (!response.ok || data.error) {
    throw new MetaGraphApiError(
      response.status,
      Number.isInteger(data.error?.code) ? data.error.code : null,
      Number.isInteger(data.error?.error_subcode) ? data.error.error_subcode : null,
      typeof data.error?.type === 'string' ? data.error.type : null,
      typeof data.error?.message === 'string' ? data.error.message : null,
    )
  }
  return data
}

async function uploadVideoToMeta(filePath, fileName, userToken) {
  const fileSize = fs.statSync(filePath).size
  const startUrl = new URL(`${graphApiBase()}/${encodeURIComponent(process.env.META_APP_ID)}/uploads`)
  startUrl.searchParams.set('file_name', fileName)
  startUrl.searchParams.set('file_length', String(fileSize))
  startUrl.searchParams.set('file_type', 'video/mp4')
  startUrl.searchParams.set('access_token', userToken)
  const uploadSession = await graphRequest(startUrl, { method: 'POST' })
  if (typeof uploadSession.id !== 'string' || !/^upload:[\w:-]+$/.test(uploadSession.id)) {
    throw new Error('Meta returned an invalid video upload session.')
  }

  const uploadUrl = new URL(`${graphApiBase()}/${uploadSession.id}`)
  const stream = fs.createReadStream(filePath)
  let response
  try {
    response = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${userToken}`,
        'Content-Length': String(fileSize),
        'Content-Type': 'application/octet-stream',
        file_offset: '0',
      },
      body: stream,
      duplex: 'half',
      signal: AbortSignal.timeout(2 * 60 * 60 * 1000),
    })
  } finally {
    stream.destroy()
  }
  const result = await response.json()
  if (!response.ok || result.error) {
    throw new MetaGraphApiError(
      response.status,
      Number.isInteger(result.error?.code) ? result.error.code : null,
      Number.isInteger(result.error?.error_subcode) ? result.error.error_subcode : null,
      typeof result.error?.type === 'string' ? result.error.type : null,
      typeof result.error?.message === 'string' ? result.error.message : null,
    )
  }
  if (typeof result.h !== 'string' || !result.h) throw new Error('Meta did not return a video upload handle.')
  return result.h
}

function publishFailureMessage(error) {
  if (error instanceof MetaGraphApiError) {
    return `Meta từ chối đăng (mã ${error.code ?? 'không rõ'}): ${redactDiagnostic(error.metaMessage || 'Không có chi tiết.')}`
  }
  if (error instanceof Error && error.name === 'TimeoutError') return 'Hết thời gian chờ khi tải video lên Meta.'
  if (error instanceof Error) return redactDiagnostic(error.message)
  return 'Không thể đăng bài lên Meta. Kiểm tra kết nối Page/quyền Meta rồi thử lại.'
}

async function publishScheduledPost(post) {
  const pageToken = decryptToken(post.pageTokenEnc)
  const tokenRow = db.prepare(`
    SELECT access_token_enc AS accessTokenEnc, expires_at AS expiresAt
    FROM meta_user_tokens WHERE workspace_id = ? AND user_id = ?
  `).get(post.workspaceId, post.connectedBy)
  if (!tokenRow) throw new Error('Cần kết nối lại Facebook để cấp quyền tải video.')
  if (tokenRow.expiresAt && tokenRow.expiresAt <= nowIso()) {
    throw new Error('Phiên Facebook đã hết hạn. Hãy kết nối lại Facebook.')
  }
  if (!JSON.parse(post.tasksJson || '[]').includes('CREATE_CONTENT')) {
    throw new Error('Tài khoản không còn quyền CREATE_CONTENT trên Page.')
  }

  let result
  if (post.videoStorageName) {
    const filePath = path.join(videoDirectory, post.videoStorageName)
    if (!fs.existsSync(filePath)) throw new Error('Không tìm thấy video trên máy chủ.')
    const fileHandle = await uploadVideoToMeta(filePath, post.videoName, decryptToken(tokenRow.accessTokenEnc))
    const publishUrl = new URL(`${graphVideoBase()}/${encodeURIComponent(post.metaPageId)}/videos`)
    const params = new URLSearchParams({
      access_token: pageToken,
      title: post.title,
      description: post.caption,
      fbuploader_video_file_chunk: fileHandle,
    })
    result = await graphRequest(publishUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    })
  } else {
    const publishUrl = new URL(`${graphApiBase()}/${encodeURIComponent(post.metaPageId)}/feed`)
    const params = new URLSearchParams({ access_token: pageToken, message: post.caption || post.title })
    result = await graphRequest(publishUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params,
    })
  }
  if (typeof result.id !== 'string' || !result.id) throw new Error('Meta did not return the published post ID.')
  const publishWarning = post.comment
    ? 'Bài đã đăng; bình luận chưa được gửi tự động. Cần cấp thêm quyền pages_manage_engagement.'
    : null
  db.prepare(`
    UPDATE posts
    SET status = 'Published', meta_post_id = ?, post_url = ?, publish_error = NULL, publish_warning = ?
    WHERE id = ? AND status = 'Scheduled' AND publishing_started_at IS NOT NULL
  `).run(result.id, `https://www.facebook.com/${result.id}`, publishWarning, post.id)
}

let publisherRunning = false
async function publishDuePosts() {
  if (publisherRunning) return
  publisherRunning = true
  try {
    const lateCutoff = new Date(Date.now() - 5 * 60 * 1000).toISOString()
    db.prepare(`
      UPDATE posts SET status = 'Failed',
        publish_error = 'Đã quá giờ đăng hơn 5 phút; bài không được tự đăng muộn. Hãy kiểm tra Page rồi lên lịch lại.'
      WHERE status = 'Scheduled' AND cancelled_at IS NULL
        AND publishing_started_at IS NULL AND scheduled_at <= ?
    `).run(lateCutoff)
    const duePosts = db.prepare(`
      SELECT posts.id, posts.workspace_id AS workspaceId, posts.page_id AS pageId,
             posts.title, posts.caption, posts.video_name AS videoName,
             posts.video_storage_name AS videoStorageName, posts.comment,
             pages.meta_page_id AS metaPageId, pages.meta_access_token_enc AS pageTokenEnc,
             pages.meta_tasks_json AS tasksJson, pages.connected_by AS connectedBy
      FROM posts JOIN pages ON pages.id = posts.page_id
      WHERE posts.status = 'Scheduled' AND posts.cancelled_at IS NULL
        AND posts.publishing_started_at IS NULL AND posts.scheduled_at <= ?
      ORDER BY posts.scheduled_at ASC LIMIT 5
    `).all(nowIso())
    for (const post of duePosts) {
      const startedAt = nowIso()
      const claimed = db.prepare(`
        UPDATE posts SET publishing_started_at = ?
        WHERE id = ? AND status = 'Scheduled' AND cancelled_at IS NULL AND publishing_started_at IS NULL
      `).run(startedAt, post.id)
      if (!claimed.changes) continue
      try {
        if (!post.metaPageId || !post.pageTokenEnc || !post.connectedBy) {
          throw new Error('Page chưa được kết nối Facebook. Hãy kết nối lại Page.')
        }
        await publishScheduledPost(post)
      } catch (error) {
        const message = publishFailureMessage(error)
        console.error(`Scheduled post ${post.id} failed: ${error instanceof MetaGraphApiError ? redactDiagnostic(error.metaMessage || 'Meta Graph API error') : error instanceof Error ? error.name : 'Unknown error'}`)
        db.prepare(`
          UPDATE posts SET status = 'Failed', publish_error = ?
          WHERE id = ? AND status = 'Scheduled'
        `).run(message, post.id)
      }
    }
  } finally {
    publisherRunning = false
  }
}

function readCookie(request, name) {
  const cookies = request.headers.cookie?.split(';') ?? []
  for (const cookie of cookies) {
    const separator = cookie.indexOf('=')
    if (separator < 0) continue
    if (cookie.slice(0, separator).trim() === name) {
      return cookie.slice(separator + 1).trim()
    }
  }
  return ''
}

function findSession(request) {
  const rawToken = readCookie(request, cookieName)
  if (!rawToken) return null
  const tokenHash = hashToken(rawToken)
  const session = db.prepare(`
    SELECT users.id AS user_id, users.email, memberships.workspace_id, memberships.role,
           workspaces.name AS workspace_name, sessions.expires_at, sessions.token_hash
    FROM sessions
    JOIN users ON users.id = sessions.user_id
    JOIN memberships ON memberships.user_id = users.id AND memberships.workspace_id = sessions.workspace_id
    JOIN workspaces ON workspaces.id = memberships.workspace_id
    WHERE sessions.token_hash = ?
  `).get(tokenHash)
  if (!session || session.expires_at <= nowIso()) {
    if (session) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash)
    return null
  }
  return session
}

function setSessionCookie(response, rawToken) {
  const crossSiteCookie = isProduction && corsOrigins.size > 0
  response.cookie(cookieName, rawToken, {
    httpOnly: true,
    secure: isProduction,
    sameSite: crossSiteCookie ? 'none' : 'lax',
    path: '/',
    maxAge: sessionLifetimeMs,
  })
}

function createSession(userId, workspaceId, response) {
  const rawToken = crypto.randomBytes(32).toString('hex')
  const createdAt = nowIso()
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(createdAt)
  db.prepare(`
    INSERT INTO sessions (token_hash, user_id, workspace_id, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(hashToken(rawToken), userId, workspaceId, new Date(Date.now() + sessionLifetimeMs).toISOString(), createdAt)
  setSessionCookie(response, rawToken)
}

function requireAuth(request, response, next) {
  const session = findSession(request)
  if (!session) {
    const crossSiteCookie = isProduction && corsOrigins.size > 0
    response.clearCookie(cookieName, { httpOnly: true, secure: isProduction, sameSite: crossSiteCookie ? 'none' : 'lax', path: '/' })
    return response.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' })
  }
  request.auth = session
  next()
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex')
}

function validEmail(value) {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
}

function safeUser(user) {
  return {
    user: { id: user.user_id, email: user.email },
    workspace: { id: user.workspace_id, name: user.workspace_name },
    role: user.role,
  }
}

app.get('/api/health', (_request, response) => response.json({ status: 'ok' }))
app.get('/api/meta/status', requireAuth, (request, response) => {
  const config = metaConfigStatus()
  const connectedCount = db.prepare(`
    SELECT COUNT(*) AS count FROM pages
    WHERE workspace_id = ? AND removed_at IS NULL AND meta_access_token_enc IS NOT NULL
  `).get(request.auth.workspace_id).count
  response.json({
    configured: config.configured,
    missing: config.missing,
    connectedPages: connectedCount,
    redirectUri,
    graphVersion,
  })
})

app.get('/api/meta/connect', requireAuth, (request, response) => {
  const config = metaConfigStatus()
  if (!config.configured) {
    return response.status(503).json({ error: `Meta OAuth chưa được cấu hình: ${config.missing.join(', ')}` })
  }
  const state = crypto.randomBytes(32).toString('base64url')
  const createdAt = nowIso()
  db.prepare('DELETE FROM meta_oauth_states WHERE expires_at <= ?').run(createdAt)
  db.prepare(`
    INSERT INTO meta_oauth_states (state_hash, user_id, workspace_id, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(hashToken(state), request.auth.user_id, request.auth.workspace_id, new Date(Date.now() + 10 * 60 * 1000).toISOString(), createdAt)

  const loginUrl = new URL(`https://www.facebook.com/${graphVersion}/dialog/oauth`)
  loginUrl.searchParams.set('client_id', process.env.META_APP_ID)
  loginUrl.searchParams.set('redirect_uri', redirectUri)
  loginUrl.searchParams.set('response_type', 'code')
  loginUrl.searchParams.set('state', state)
  loginUrl.searchParams.set('scope', 'pages_show_list,pages_read_engagement,pages_manage_posts')
  response.redirect(loginUrl.toString())
})

app.get('/api/meta/callback', async (request, response) => {
  const state = typeof request.query.state === 'string' ? request.query.state : ''
  const code = typeof request.query.code === 'string' ? request.query.code : ''
  const providerError = typeof request.query.error === 'string' ? request.query.error : ''
  if (!state) return response.status(400).send('OAuth state is required.')

  const oauthState = db.prepare(`
    SELECT state_hash, user_id, workspace_id, expires_at FROM meta_oauth_states WHERE state_hash = ?
  `).get(hashToken(state))
  if (!oauthState || oauthState.expires_at <= nowIso()) {
    if (oauthState) db.prepare('DELETE FROM meta_oauth_states WHERE state_hash = ?').run(oauthState.state_hash)
    return response.status(400).send('OAuth state is invalid or expired.')
  }
  db.prepare('DELETE FROM meta_oauth_states WHERE state_hash = ?').run(oauthState.state_hash)

  const session = findSession(request)
  if (!session || session.user_id !== oauthState.user_id || session.workspace_id !== oauthState.workspace_id) {
    return response.status(401).send('Please return to Huddle and sign in as the account that started this connection.')
  }
  if (providerError || !code) {
    const resultUrl = new URL('/', appUrl)
    resultUrl.searchParams.set('meta', providerError ? 'cancelled' : 'error')
    return response.redirect(resultUrl.toString())
  }

  let callbackStage = 'exchange authorization code'
  try {
    const accessUrl = new URL(`${graphApiBase()}/oauth/access_token`)
    accessUrl.searchParams.set('client_id', process.env.META_APP_ID)
    accessUrl.searchParams.set('client_secret', process.env.META_APP_SECRET)
    accessUrl.searchParams.set('redirect_uri', redirectUri)
    accessUrl.searchParams.set('code', code)
    const shortToken = await graphRequest(accessUrl)
    if (typeof shortToken.access_token !== 'string') throw new Error('Meta did not return a user access token.')

    callbackStage = 'exchange long-lived user token'
    const exchangeUrl = new URL(`${graphApiBase()}/oauth/access_token`)
    exchangeUrl.searchParams.set('grant_type', 'fb_exchange_token')
    exchangeUrl.searchParams.set('client_id', process.env.META_APP_ID)
    exchangeUrl.searchParams.set('client_secret', process.env.META_APP_SECRET)
    exchangeUrl.searchParams.set('fb_exchange_token', shortToken.access_token)
    const longToken = await graphRequest(exchangeUrl)
    if (typeof longToken.access_token !== 'string') throw new Error('Meta did not return an extended user access token.')
    const tokenExpiresAt = Number.isFinite(longToken.expires_in) && longToken.expires_in > 0
      ? new Date(Date.now() + longToken.expires_in * 1000).toISOString()
      : null
    db.prepare(`
      INSERT INTO meta_user_tokens (workspace_id, user_id, access_token_enc, expires_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, user_id) DO UPDATE SET
        access_token_enc = excluded.access_token_enc, expires_at = excluded.expires_at, updated_at = excluded.updated_at
    `).run(oauthState.workspace_id, oauthState.user_id, encryptToken(longToken.access_token), tokenExpiresAt, nowIso())

    callbackStage = 'retrieve managed Pages'
    const pagesUrl = new URL(`${graphApiBase()}/me/accounts`)
    pagesUrl.searchParams.set('fields', 'id,name,access_token,tasks')
    pagesUrl.searchParams.set('limit', '100')
    pagesUrl.searchParams.set('access_token', longToken.access_token)
    const metaPages = []
    let nextUrl = pagesUrl
    while (nextUrl) {
      const result = await graphRequest(nextUrl)
      if (Array.isArray(result.data)) metaPages.push(...result.data)
      const next = result.paging?.next
      if (!next) break
      const parsedNext = new URL(next)
      if (parsedNext.origin !== new URL(graphApiBase()).origin) throw new Error('Unexpected Meta pagination host.')
      nextUrl = parsedNext
    }

    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString()
    const createdAt = nowIso()
    callbackStage = 'save Page candidates'
    const connection = db.transaction(() => {
      db.prepare('DELETE FROM meta_page_candidates WHERE expires_at <= ?').run(createdAt)
      const insert = db.prepare(`
        INSERT INTO meta_page_candidates (
          id, workspace_id, user_id, meta_page_id, name, access_token_enc, tasks_json, expires_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      let candidateCount = 0
      for (const page of metaPages) {
        if (typeof page.id !== 'string' || typeof page.name !== 'string' || typeof page.access_token !== 'string') continue
        const tasks = Array.isArray(page.tasks) ? page.tasks.filter((task) => typeof task === 'string') : []
        insert.run(
          crypto.randomUUID(),
          oauthState.workspace_id,
          oauthState.user_id,
          page.id,
          page.name,
          encryptToken(page.access_token),
          JSON.stringify(tasks),
          expiresAt,
          createdAt,
        )
        candidateCount += 1
      }
      return candidateCount
    })
    const candidateCount = connection()
    const resultUrl = new URL('/', appUrl)
    resultUrl.searchParams.set('meta', candidateCount > 0 ? 'select' : 'empty')
    return response.redirect(resultUrl.toString())
  } catch (error) {
    const details = error instanceof MetaGraphApiError
      ? `HTTP ${error.status}, Graph code ${error.code ?? 'unknown'}, subcode ${error.subcode ?? 'unknown'}, type ${error.type ?? 'unknown'}, message ${redactDiagnostic(error.metaMessage || 'not provided')}`
      : error instanceof Error ? error.name : 'Unknown error'
    console.error(`Meta OAuth callback failed during ${callbackStage}: ${details}`)
    const resultUrl = new URL('/', appUrl)
    resultUrl.searchParams.set('meta', 'error')
    return response.redirect(resultUrl.toString())
  }
})

app.get('/api/meta/candidates', requireAuth, (request, response) => {
  const now = nowIso()
  db.prepare('DELETE FROM meta_page_candidates WHERE expires_at <= ?').run(now)
  const candidates = db.prepare(`
    SELECT id, meta_page_id AS metaPageId, name, tasks_json AS tasksJson, expires_at AS expiresAt
    FROM meta_page_candidates
    WHERE workspace_id = ? AND user_id = ? AND expires_at > ?
    ORDER BY name
  `).all(request.auth.workspace_id, request.auth.user_id, now)
  response.json({
    candidates: candidates.map((candidate) => ({
      id: candidate.id,
      metaPageId: candidate.metaPageId,
      name: candidate.name,
      tasks: JSON.parse(candidate.tasksJson),
      expiresAt: candidate.expiresAt,
    })),
  })
})

app.post('/api/meta/connect-pages', requireAuth, (request, response) => {
  const candidateIds = request.body.candidateIds
  if (!Array.isArray(candidateIds) || candidateIds.length === 0 || candidateIds.length > 100 ||
      candidateIds.some((id) => typeof id !== 'string') || new Set(candidateIds).size !== candidateIds.length) {
    return response.status(400).json({ error: 'Chọn ít nhất một Page hợp lệ để kết nối.' })
  }
  const now = nowIso()
  const placeholders = candidateIds.map(() => '?').join(',')
  const candidates = db.prepare(`
    SELECT id, meta_page_id, name, access_token_enc, tasks_json
    FROM meta_page_candidates
    WHERE workspace_id = ? AND user_id = ? AND expires_at > ? AND id IN (${placeholders})
  `).all(request.auth.workspace_id, request.auth.user_id, now, ...candidateIds)
  if (candidates.length !== candidateIds.length) {
    return response.status(400).json({ error: 'Một số lựa chọn đã hết hạn. Kết nối Facebook lại để tải danh sách mới.' })
  }
  const pagesWithoutPublishingTask = candidates.filter((candidate) => !JSON.parse(candidate.tasks_json).includes('CREATE_CONTENT'))
  if (pagesWithoutPublishingTask.length) {
    return response.status(403).json({ error: 'Admin chưa có quyền CREATE_CONTENT trên mọi Page đã chọn. Chỉ chọn Page được cấp quyền đăng nội dung.' })
  }

  const savePages = db.transaction(() => {
    const upsert = db.prepare(`
      INSERT INTO pages (
        id, workspace_id, name, team, voice, meta_page_id, meta_access_token_enc,
        meta_tasks_json, connected_by, connected_at, created_at
      ) VALUES (?, ?, ?, '', '', ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_id, meta_page_id) WHERE meta_page_id IS NOT NULL
      DO UPDATE SET name = excluded.name, meta_access_token_enc = excluded.meta_access_token_enc,
        meta_tasks_json = excluded.meta_tasks_json, connected_by = excluded.connected_by,
        connected_at = excluded.connected_at, removed_at = NULL
    `)
    for (const candidate of candidates) {
      upsert.run(
        crypto.randomUUID(),
        request.auth.workspace_id,
        candidate.name,
        candidate.meta_page_id,
        candidate.access_token_enc,
        candidate.tasks_json,
        request.auth.user_id,
        now,
        now,
      )
    }
    db.prepare(`DELETE FROM meta_page_candidates WHERE id IN (${placeholders})`).run(...candidateIds)
  })
  savePages()

  const selectedMetaPageIds = candidates.map((candidate) => candidate.meta_page_id)
  const selectedPlaceholders = selectedMetaPageIds.map(() => '?').join(',')
  const pages = db.prepare(`
    SELECT id, name, team, voice, meta_page_id AS metaPageId
    FROM pages WHERE workspace_id = ? AND removed_at IS NULL AND meta_page_id IN (${selectedPlaceholders})
  `).all(request.auth.workspace_id, ...selectedMetaPageIds)
  response.json({ pages: pages.map((page) => ({ ...page, isConnected: true })) })
})

app.get('/api/auth/setup-status', (_request, response) => {
  const userCount = db.prepare('SELECT COUNT(*) AS count FROM users').get().count
  response.json({ initialized: userCount > 0 })
})

app.post('/api/auth/register', registerLimiter, (request, response) => {
  const email = typeof request.body.email === 'string' ? request.body.email.trim().toLowerCase() : ''
  const password = request.body.password
  const workspaceName = typeof request.body.workspaceName === 'string' ? request.body.workspaceName.trim() : ''
  const inviteToken = typeof request.body.inviteToken === 'string' ? request.body.inviteToken.trim() : ''
  if (!validEmail(email)) return response.status(400).json({ error: 'Nhập địa chỉ email hợp lệ.' })
  if (typeof password !== 'string' || password.length < 12 || password.length > 256) {
    return response.status(400).json({ error: 'Mật khẩu cần dài từ 12 đến 256 ký tự.' })
  }

  const count = db.prepare('SELECT COUNT(*) AS count FROM users').get().count
  let workspaceId
  let role
  if (count === 0 && !inviteToken) {
    if (workspaceName.length < 2 || workspaceName.length > 80) {
      return response.status(400).json({ error: 'Tên workspace cần dài từ 2 đến 80 ký tự.' })
    }
    workspaceId = crypto.randomUUID()
    role = 'owner'
  } else {
    if (!inviteToken) return response.status(403).json({ error: 'Đăng ký workspace mới đã khóa. Hãy dùng lời mời từ admin.' })
    const invite = db.prepare(`
      SELECT workspace_id, expires_at, used_at FROM invitations WHERE token_hash = ?
    `).get(hashToken(inviteToken))
    if (!invite || invite.used_at || invite.expires_at <= nowIso()) {
      return response.status(400).json({ error: 'Lời mời không hợp lệ hoặc đã hết hạn.' })
    }
    workspaceId = invite.workspace_id
    role = 'admin'
  }

  const userId = crypto.randomUUID()
  const salt = crypto.randomBytes(16).toString('hex')
  const passwordHash = hashPassword(password, salt)
  const createdAt = nowIso()
  try {
    const createUser = db.transaction(() => {
      if (role === 'owner') {
        const currentCount = db.prepare('SELECT COUNT(*) AS count FROM users').get().count
        if (currentCount > 0) throw new Error('FIRST_USER_EXISTS')
        db.prepare('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)').run(workspaceId, workspaceName, createdAt)
      } else {
        const invite = db.prepare(`
          SELECT workspace_id FROM invitations
          WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
        `).get(hashToken(inviteToken), createdAt)
        if (!invite || invite.workspace_id !== workspaceId) throw new Error('INVITE_INVALID')
      }
      db.prepare(`
        INSERT INTO users (id, email, password_salt, password_hash, created_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(userId, email, salt, passwordHash, createdAt)
      db.prepare('INSERT INTO memberships (workspace_id, user_id, role) VALUES (?, ?, ?)').run(workspaceId, userId, role)
      if (role === 'admin') {
        db.prepare('UPDATE invitations SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').run(createdAt, hashToken(inviteToken))
      }
    })
    createUser()
  } catch (error) {
    if (error instanceof Error && error.message === 'INVITE_INVALID') {
      return response.status(400).json({ error: 'Lời mời đã được sử dụng hoặc hết hạn.' })
    }
    if (error instanceof Error && error.message === 'FIRST_USER_EXISTS') {
      return response.status(403).json({ error: 'Workspace đã được tạo. Hãy dùng lời mời từ owner để đăng ký admin.' })
    }
    if (error && typeof error === 'object' && 'code' in error && error.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return response.status(409).json({ error: 'Email này đã có tài khoản.' })
    }
    console.error('Registration failed:', error)
    return response.status(500).json({ error: 'Không thể tạo tài khoản.' })
  }

  createSession(userId, workspaceId, response)
  const user = db.prepare(`
    SELECT users.id AS user_id, users.email, memberships.workspace_id, memberships.role,
           workspaces.name AS workspace_name
    FROM users JOIN memberships ON memberships.user_id = users.id
    JOIN workspaces ON workspaces.id = memberships.workspace_id WHERE users.id = ?
  `).get(userId)
  response.status(201).json(safeUser(user))
})

app.post('/api/auth/login', loginLimiter, (request, response) => {
  const email = typeof request.body.email === 'string' ? request.body.email.trim().toLowerCase() : ''
  const password = request.body.password
  if (!validEmail(email) || typeof password !== 'string' || password.length > 256) {
    return response.status(400).json({ error: 'Email hoặc mật khẩu không đúng.' })
  }
  const user = db.prepare(`
    SELECT users.id AS user_id, users.email, users.password_salt, users.password_hash,
           memberships.workspace_id, memberships.role, workspaces.name AS workspace_name
    FROM users
    JOIN memberships ON memberships.user_id = users.id
    JOIN workspaces ON workspaces.id = memberships.workspace_id
    WHERE users.email = ?
  `).get(email)
  if (!user) return response.status(401).json({ error: 'Email hoặc mật khẩu không đúng.' })
  const actualHash = Buffer.from(hashPassword(password, user.password_salt), 'hex')
  const expectedHash = Buffer.from(user.password_hash, 'hex')
  if (actualHash.length !== expectedHash.length || !crypto.timingSafeEqual(actualHash, expectedHash)) {
    return response.status(401).json({ error: 'Email hoặc mật khẩu không đúng.' })
  }
  createSession(user.user_id, user.workspace_id, response)
  response.json(safeUser(user))
})

app.get('/api/auth/me', requireAuth, (request, response) => response.json(safeUser(request.auth)))
app.post('/api/auth/logout', (request, response) => {
  const rawToken = readCookie(request, cookieName)
  if (rawToken) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(rawToken))
  const crossSiteCookie = isProduction && corsOrigins.size > 0
  response.clearCookie(cookieName, { httpOnly: true, secure: isProduction, sameSite: crossSiteCookie ? 'none' : 'lax', path: '/' })
  response.status(204).end()
})

app.post('/api/admin/invitations', requireAuth, (request, response) => {
  if (request.auth.role !== 'owner') return response.status(403).json({ error: 'Chỉ owner mới được mời admin.' })
  const token = crypto.randomBytes(32).toString('base64url')
  const createdAt = nowIso()
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()
  db.prepare(`
    INSERT INTO invitations (token_hash, workspace_id, created_by, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(hashToken(token), request.auth.workspace_id, request.auth.user_id, expiresAt, createdAt)
  response.status(201).json({ inviteUrl: `/?invite=${encodeURIComponent(token)}`, expiresAt })
})

app.get('/api/pages', requireAuth, (request, response) => {
  const pages = db.prepare(`
    SELECT id, name, team, voice, meta_page_id AS metaPageId,
           CASE WHEN meta_access_token_enc IS NOT NULL THEN 1 ELSE 0 END AS isConnected,
           connected_at AS connectedAt, meta_tasks_json AS tasksJson
    FROM pages WHERE workspace_id = ? AND removed_at IS NULL ORDER BY created_at DESC
  `).all(request.auth.workspace_id)
  response.json({
    pages: pages.map((page) => ({
      id: page.id,
      name: page.name,
      team: page.team,
      voice: page.voice,
      metaPageId: page.metaPageId,
      isConnected: Boolean(page.isConnected),
      connectedAt: page.connectedAt,
      tasks: page.tasksJson ? JSON.parse(page.tasksJson) : [],
    })),
  })
})

app.post('/api/pages', requireAuth, (request, response) => {
  const name = typeof request.body.name === 'string' ? request.body.name.trim() : ''
  const team = typeof request.body.team === 'string' ? request.body.team.trim() : ''
  const voice = typeof request.body.voice === 'string' ? request.body.voice.trim() : ''
  if (!name || name.length > 120 || team.length > 120 || voice.length > 80) {
    return response.status(400).json({ error: 'Tên Page bắt buộc; các trường không được vượt quá giới hạn.' })
  }
  const page = { id: crypto.randomUUID(), name, team, voice, metaPageId: null, isConnected: false, connectedAt: null, tasks: [] }
  db.prepare(`
    INSERT INTO pages (id, workspace_id, name, team, voice, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(page.id, request.auth.workspace_id, page.name, page.team, page.voice, nowIso())
  response.status(201).json(page)
})

app.put('/api/pages/:id', requireAuth, (request, response) => {
  const name = typeof request.body.name === 'string' ? request.body.name.trim() : ''
  const team = typeof request.body.team === 'string' ? request.body.team.trim() : ''
  const voice = typeof request.body.voice === 'string' ? request.body.voice.trim() : ''
  if (!name || name.length > 120 || team.length > 120 || voice.length > 80) {
    return response.status(400).json({ error: 'Tên Page bắt buộc; các trường không được vượt quá giới hạn.' })
  }
  const result = db.prepare(`
    UPDATE pages SET name = ?, team = ?, voice = ?
    WHERE id = ? AND workspace_id = ? AND removed_at IS NULL
  `).run(name, team, voice, request.params.id, request.auth.workspace_id)
  if (!result.changes) return response.status(404).json({ error: 'Không tìm thấy Page này trong workspace.' })
  response.json({ id: request.params.id, name, team, voice })
})

app.delete('/api/pages/:id', requireAuth, (request, response) => {
  const pageId = request.params.id
  const activePublish = db.prepare(`
    SELECT 1 FROM posts
    WHERE page_id = ? AND workspace_id = ? AND status = 'Scheduled'
      AND publishing_started_at IS NOT NULL AND cancelled_at IS NULL
  `).get(pageId, request.auth.workspace_id)
  if (activePublish) return response.status(409).json({ error: 'Page đang có bài đăng được gửi lên Meta. Hãy đợi hoàn tất rồi thử gỡ lại.' })
  const removePage = db.transaction(() => {
    const page = db.prepare('SELECT id FROM pages WHERE id = ? AND workspace_id = ? AND removed_at IS NULL').get(pageId, request.auth.workspace_id)
    if (!page) return null
    const now = nowIso()
    const result = db.prepare(`
      UPDATE posts SET cancelled_at = ?
      WHERE page_id = ? AND workspace_id = ? AND status IN ('Draft', 'Scheduled') AND cancelled_at IS NULL
    `).run(now, pageId, request.auth.workspace_id)
    db.prepare(`
      UPDATE pages SET removed_at = ?, meta_access_token_enc = NULL, connected_by = NULL, connected_at = NULL
      WHERE id = ? AND workspace_id = ?
    `).run(now, pageId, request.auth.workspace_id)
    return { cancelledPosts: result.changes }
  })
  const result = removePage()
  if (!result) return response.status(404).json({ error: 'Không tìm thấy Page này trong workspace.' })
  response.json(result)
})

app.get('/api/posts', requireAuth, (request, response) => {
  const posts = db.prepare(`
    SELECT posts.id, posts.page_id AS pageId, posts.title, posts.caption, posts.video_name AS videoName,
           posts.video_storage_name IS NOT NULL AS hasVideo,
           posts.video_size_bytes AS videoSizeBytes,
           posts.comment, posts.scheduled_at AS scheduledAt,
           CASE WHEN posts.cancelled_at IS NOT NULL THEN 'Cancelled'
                WHEN posts.status = 'Scheduled' AND posts.publishing_started_at IS NOT NULL THEN 'Publishing'
                ELSE posts.status END AS status,
           posts.post_url AS postUrl, posts.publish_error AS publishError,
           posts.publish_warning AS publishWarning, pages.name AS pageName, pages.team AS pageTeam
    FROM posts JOIN pages ON pages.id = posts.page_id
    WHERE posts.workspace_id = ? ORDER BY posts.scheduled_at ASC
  `).all(request.auth.workspace_id)
  response.json({
    posts: posts.map((post) => ({
      ...post,
      videoUrl: post.hasVideo ? `/api/posts/${post.id}/video` : null,
      hasVideo: Boolean(post.hasVideo),
    })),
  })
})

app.get('/api/posts/:id/video', requireAuth, (request, response, next) => {
  const post = db.prepare(`
    SELECT video_storage_name AS storageName
    FROM posts WHERE id = ? AND workspace_id = ?
  `).get(request.params.id, request.auth.workspace_id)
  if (!post?.storageName) return response.status(404).json({ error: 'Bài đăng không có video đã tải lên.' })
  const videoPath = path.join(videoDirectory, post.storageName)
  if (!fs.existsSync(videoPath)) return response.status(404).json({ error: 'Không tìm thấy tệp video trên máy chủ.' })
  response.sendFile(post.storageName, {
    root: videoDirectory,
    dotfiles: 'deny',
    headers: {
      'Cache-Control': 'private, no-store',
      'Content-Disposition': 'inline; filename="video.mp4"',
    },
  }, (error) => {
    if (error && !response.headersSent) next(error)
  })
})

app.post('/api/posts', requireAuth, receivePostVideo, (request, response, next) => {
  const body = request.body ?? {}
  const uploadedFile = request.file
  const pageId = typeof body.pageId === 'string' ? body.pageId : ''
  const title = typeof body.title === 'string' ? body.title.trim() : ''
  const caption = typeof body.caption === 'string' ? body.caption : ''
  const videoName = uploadedFile
    ? safeVideoDisplayName(uploadedFile.originalname)
    : typeof body.videoName === 'string' ? body.videoName.trim() : ''
  const comment = typeof body.comment === 'string' ? body.comment : ''
  const status = body.status === 'Draft' ? 'Draft' : body.status === 'Scheduled' ? 'Scheduled' : ''
  const scheduledAt = typeof body.scheduledAt === 'string' ? body.scheduledAt : ''
  const timestamp = Date.parse(scheduledAt)
  if (!pageId || !title || title.length > 200 || caption.length > 10_000 || videoName.length > 255 || comment.length > 5_000) {
    removeUploadedVideo(request)
    return response.status(400).json({ error: 'Thiếu Page/tiêu đề hoặc nội dung vượt quá giới hạn.' })
  }
  if (!status || !Number.isFinite(timestamp)) {
    removeUploadedVideo(request)
    return response.status(400).json({ error: 'Trạng thái hoặc giờ đăng không hợp lệ.' })
  }
  if (status === 'Scheduled' && timestamp <= Date.now()) {
    removeUploadedVideo(request)
    return response.status(400).json({ error: 'Giờ đăng cần nằm trong tương lai.' })
  }
  if (uploadedFile && !isMp4File(uploadedFile.path)) {
    removeUploadedVideo(request)
    return response.status(400).json({ error: 'Tệp được chọn không có định dạng MP4 hợp lệ.' })
  }
  const page = db.prepare(`
    SELECT id, name, team FROM pages WHERE id = ? AND workspace_id = ? AND removed_at IS NULL
  `).get(pageId, request.auth.workspace_id)
  if (!page) {
    removeUploadedVideo(request)
    return response.status(404).json({ error: 'Page không tồn tại trong workspace.' })
  }
  const post = {
    id: crypto.randomUUID(),
    pageId,
    title,
    caption,
    videoName,
    videoUrl: null,
    videoSizeBytes: uploadedFile?.size ?? null,
    comment,
    scheduledAt: new Date(timestamp).toISOString(),
    status,
    postUrl: null,
    publishError: null,
    publishWarning: null,
    pageName: page.name,
    pageTeam: page.team,
  }
  post.videoUrl = uploadedFile ? `/api/posts/${post.id}/video` : null
  try {
    db.prepare(`
      INSERT INTO posts (
        id, workspace_id, page_id, title, caption, video_name, video_storage_name,
        video_size_bytes, comment, scheduled_at, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      post.id,
      request.auth.workspace_id,
      pageId,
      title,
      caption,
      videoName,
      uploadedFile?.filename ?? null,
      uploadedFile?.size ?? null,
      comment,
      post.scheduledAt,
      status,
      nowIso(),
    )
  } catch (error) {
    removeUploadedVideo(request)
    return next(error)
  }
  response.status(201).json(post)
})

app.delete('/api/posts/:id', requireAuth, (request, response, next) => {
  const post = db.prepare(`
    SELECT video_storage_name AS storageName FROM posts
    WHERE id = ? AND workspace_id = ? AND status IN ('Draft', 'Scheduled')
      AND cancelled_at IS NULL AND publishing_started_at IS NULL
  `).get(request.params.id, request.auth.workspace_id)
  if (!post) return response.status(404).json({ error: 'Không tìm thấy bài nháp hoặc bài đang chờ có thể xóa.' })
  const result = db.prepare(`
    DELETE FROM posts WHERE id = ? AND workspace_id = ? AND status IN ('Draft', 'Scheduled')
      AND cancelled_at IS NULL AND publishing_started_at IS NULL
  `).run(request.params.id, request.auth.workspace_id)
  if (!result.changes) return response.status(404).json({ error: 'Không tìm thấy bài nháp hoặc bài đang chờ có thể xóa.' })
  if (post.storageName) {
    try {
      fs.unlinkSync(path.join(videoDirectory, post.storageName))
    } catch (error) {
      if (error.code !== 'ENOENT') return next(error)
    }
  }
  response.status(204).end()
})

app.use('/api', (_request, response) => response.status(404).json({ error: 'Không tìm thấy API endpoint.' }))

app.use((error, _request, response, _next) => {
  console.error('Unhandled API error:', error)
  response.status(500).json({ error: 'Lỗi máy chủ. Vui lòng thử lại sau.' })
})

const publisherPollIntervalMs = Number(process.env.PUBLISHER_POLL_INTERVAL_MS || 15_000)
if (!Number.isSafeInteger(publisherPollIntervalMs) || publisherPollIntervalMs < 100) {
  throw new Error('PUBLISHER_POLL_INTERVAL_MS must be an integer of at least 100.')
}
const publisherTimer = setInterval(() => {
  publishDuePosts().catch((error) => console.error('Scheduled publishing worker failed:', error))
}, publisherPollIntervalMs)
publisherTimer.unref()
publishDuePosts().catch((error) => console.error('Scheduled publishing worker failed:', error))

app.listen(port, '127.0.0.1', () => {
  console.log(`Huddle API ready on http://127.0.0.1:${port}`)
})
