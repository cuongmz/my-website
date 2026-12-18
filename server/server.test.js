import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { after, before, test } from 'node:test'

const serverPath = fileURLToPath(new URL('./index.js', import.meta.url))
const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'huddle-api-test-'))
const databasePath = path.join(temporaryDirectory, 'test.sqlite')
let apiBase = ''
let serverProcess
let graphServer
let graphBase = ''
const graphRequests = []

async function unusedPort() {
  const listener = net.createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  if (!address || typeof address === 'string') throw new Error('Could not determine test server port.')
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()))
  return address.port
}

async function startServer() {
  const port = await unusedPort()
  apiBase = `http://127.0.0.1:${port}`
  serverProcess = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      API_PORT: String(port),
      DATABASE_PATH: databasePath,
      META_APP_ID: 'test-meta-app-id',
      META_APP_SECRET: 'test-meta-app-secret',
      META_REDIRECT_URI: 'http://127.0.0.1:5173/api/meta/callback',
      META_TOKEN_ENCRYPTION_KEY: 'a'.repeat(64),
      META_TEST_GRAPH_URL: graphBase,
      PUBLISHER_POLL_INTERVAL_MS: '100',
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let serverOutput = ''
  serverProcess.stdout.setEncoding('utf8').on('data', (chunk) => { serverOutput += chunk })
  serverProcess.stderr.setEncoding('utf8').on('data', (chunk) => { serverOutput += chunk })
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (serverProcess.exitCode !== null) throw new Error(`Test API exited early: ${serverOutput}`)
    try {
      const response = await fetch(`${apiBase}/api/health`)
      if (response.ok) return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }
  throw new Error(`Test API did not become ready: ${serverOutput}`)
}

async function startGraphMock() {
  const port = await unusedPort()
  graphBase = `http://127.0.0.1:${port}`
  graphServer = createServer((request, response) => {
    const url = new URL(request.url, graphBase)
    graphRequests.push({ method: request.method, pathname: url.pathname })
    response.setHeader('Content-Type', 'application/json')
    if (url.pathname.endsWith('/oauth/access_token')) {
      const accessToken = url.searchParams.has('grant_type') ? 'mock-long-user-token' : 'mock-short-user-token'
      response.end(JSON.stringify({ access_token: accessToken, expires_in: 5_184_000 }))
      return
    }
    if (url.pathname.endsWith('/me/accounts')) {
      response.end(JSON.stringify({
        data: [
          { id: 'page-001', name: 'Mock Football Page', access_token: 'mock-page-token-001', tasks: ['CREATE_CONTENT'] },
          { id: 'page-002', name: 'Mock Basketball Page', access_token: 'mock-page-token-002', tasks: ['MODERATE'] },
        ],
      }))
      return
    }
    if (url.pathname.endsWith('/uploads') && request.method === 'POST') {
      response.end(JSON.stringify({ id: 'upload:mock-session-001' }))
      return
    }
    if (url.pathname.endsWith('/upload:mock-session-001') && request.method === 'POST') {
      let byteCount = 0
      request.on('data', (chunk) => { byteCount += chunk.length })
      request.on('end', () => response.end(JSON.stringify({ h: byteCount === 12 ? 'mock-video-handle' : '' })))
      return
    }
    if (url.pathname.endsWith('/page-001/videos') && request.method === 'POST') {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', (chunk) => { body += chunk })
      request.on('end', () => {
        const parameters = new URLSearchParams(body)
        if (parameters.get('fbuploader_video_file_chunk') === 'mock-video-handle') {
          response.end(JSON.stringify({ id: 'page-001_video-001' }))
        } else {
          response.statusCode = 400
          response.end(JSON.stringify({ error: { message: 'Video handle did not match.' } }))
        }
      })
      return
    }
    response.statusCode = 404
    response.end(JSON.stringify({ error: { message: 'Unexpected mock endpoint.' } }))
  })
  graphServer.listen(port, '127.0.0.1')
  await once(graphServer, 'listening')
}

async function stopServer() {
  if (!serverProcess || serverProcess.exitCode !== null) return
  serverProcess.kill()
  await once(serverProcess, 'exit')
}

async function request(endpoint, { method = 'GET', body, cookie, redirect = 'follow' } = {}) {
  const headers = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (cookie) headers.Cookie = cookie
  const response = await fetch(`${apiBase}${endpoint}`, {
    method,
    headers,
    redirect,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const contentType = response.headers.get('content-type') ?? ''
  const data = response.status === 204 || response.status >= 300 && response.status < 400
    ? null
    : contentType.includes('application/json') ? await response.json() : await response.text()
  return { response, data }
}

function sessionCookie(response) {
  const cookie = response.headers.get('set-cookie')
  assert.ok(cookie?.startsWith('huddle_session='), 'expected an HttpOnly session cookie')
  return cookie.split(';', 1)[0]
}

before(async () => {
  await startGraphMock()
  await startServer()
})

after(async () => {
  await stopServer()
  if (graphServer?.listening) await new Promise((resolve, reject) => graphServer.close((error) => error ? reject(error) : resolve()))
  fs.rmSync(temporaryDirectory, { recursive: true, force: true })
})

test('owner registration, invited admin, and workspace data are persisted and scoped', async () => {
  let result = await request('/api/auth/setup-status')
  assert.deepEqual(result.data, { initialized: false })

  result = await request('/api/auth/register', {
    method: 'POST',
    body: {
      email: 'owner@example.test',
      password: 'a long test-only password 2026',
      workspaceName: 'Test Football Workspace',
    },
  })
  assert.equal(result.response.status, 201)
  const ownerCookie = sessionCookie(result.response)
  assert.equal(result.data.role, 'owner')

  result = await request('/api/meta/status', { cookie: ownerCookie })
  assert.equal(result.data.configured, true)
  assert.equal(result.data.connectedPages, 0)
  assert.equal(Object.hasOwn(result.data, 'appSecret'), false)

  result = await request('/api/meta/connect', { cookie: ownerCookie, redirect: 'manual' })
  assert.equal(result.response.status, 302)
  const loginUrl = new URL(result.response.headers.get('location'))
  assert.equal(loginUrl.hostname, 'www.facebook.com')
  assert.equal(loginUrl.searchParams.get('redirect_uri'), 'http://127.0.0.1:5173/api/meta/callback')
  assert.equal(loginUrl.searchParams.get('scope'), 'pages_show_list,pages_read_engagement,pages_manage_posts')
  const oauthState = loginUrl.searchParams.get('state')

  result = await request(`/api/meta/callback?state=${oauthState}&code=mock-code`, { cookie: ownerCookie, redirect: 'manual' })
  assert.equal(result.response.status, 302)
  assert.match(result.response.headers.get('location'), /meta=select/)

  result = await request('/api/meta/candidates', { cookie: ownerCookie })
  assert.equal(result.data.candidates.length, 2)
  assert.equal(result.data.candidates.some((candidate) => 'access_token' in candidate), false)
  const selectedCandidate = result.data.candidates.find((candidate) => candidate.metaPageId === 'page-001')
  assert.ok(selectedCandidate)
  const restrictedCandidate = result.data.candidates.find((candidate) => candidate.metaPageId === 'page-002')
  assert.ok(restrictedCandidate)
  result = await request('/api/meta/connect-pages', {
    method: 'POST',
    cookie: ownerCookie,
    body: { candidateIds: [restrictedCandidate.id] },
  })
  assert.equal(result.response.status, 403)
  result = await request('/api/meta/connect-pages', {
    method: 'POST',
    cookie: ownerCookie,
    body: { candidateIds: [selectedCandidate.id] },
  })
  assert.equal(result.response.status, 200)
  assert.equal(result.data.pages.length, 1)
  assert.equal(result.data.pages[0].isConnected, true)
  const testDatabase = new Database(databasePath, { readonly: true })
  const storedToken = testDatabase.prepare('SELECT meta_access_token_enc FROM pages WHERE meta_page_id = ?').get('page-001')
  assert.ok(storedToken.meta_access_token_enc.includes('.'))
  assert.equal(storedToken.meta_access_token_enc.includes('mock-page-token-001'), false)
  const storedUserToken = testDatabase.prepare('SELECT access_token_enc FROM meta_user_tokens').get()
  assert.ok(storedUserToken.access_token_enc.includes('.'))
  assert.equal(storedUserToken.access_token_enc.includes('mock-long-user-token'), false)
  testDatabase.close()
  const connectedPageId = result.data.pages[0].id

  result = await request('/api/auth/register', {
    method: 'POST',
    body: { email: 'uninvited@example.test', password: 'a long test-only password 2026' },
  })
  assert.equal(result.response.status, 403)

  result = await request('/api/pages', {
    method: 'POST',
    cookie: ownerCookie,
    body: { name: 'Test Page', team: 'Test Team', voice: 'Analysis' },
  })
  assert.equal(result.response.status, 201)
  const pageId = result.data.id

  result = await request('/api/posts', {
    method: 'POST',
    cookie: ownerCookie,
    body: {
      pageId,
      title: 'Test scheduled video',
      caption: 'Test caption',
      videoName: 'demo.mp4',
      comment: 'Test follow-up comment',
      scheduledAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      status: 'Scheduled',
    },
  })
  assert.equal(result.response.status, 201)
  assert.equal(result.data.status, 'Scheduled')
  const postIdForJsonPost = result.data.id

  const mp4Bytes = Buffer.from([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])
  const uploadBody = new FormData()
  uploadBody.set('pageId', pageId)
  uploadBody.set('title', 'Uploaded video draft')
  uploadBody.set('caption', 'Uploaded video caption')
  uploadBody.set('comment', 'A saved comment')
  uploadBody.set('scheduledAt', new Date(Date.now() + 60 * 60 * 1000).toISOString())
  uploadBody.set('status', 'Draft')
  uploadBody.append('video', new Blob([mp4Bytes], { type: 'video/mp4' }), 'practice clip.mp4')
  const uploadResponse = await fetch(`${apiBase}/api/posts`, {
    method: 'POST',
    headers: { Cookie: ownerCookie },
    body: uploadBody,
  })
  const uploadedPost = await uploadResponse.json()
  assert.equal(uploadResponse.status, 201)
  assert.equal(uploadedPost.videoName, 'practice clip.mp4')
  assert.equal(uploadedPost.videoSizeBytes, mp4Bytes.length)
  assert.equal(uploadedPost.videoUrl, `/api/posts/${uploadedPost.id}/video`)

  const uploadDatabase = new Database(databasePath, { readonly: true })
  const storedVideoName = uploadDatabase.prepare('SELECT video_storage_name FROM posts WHERE id = ?').get(uploadedPost.id).video_storage_name
  uploadDatabase.close()
  const storedVideoPath = path.join(temporaryDirectory, 'videos', storedVideoName)
  assert.equal(fs.existsSync(storedVideoPath), true)
  const videoResponse = await fetch(`${apiBase}${uploadedPost.videoUrl}`, { headers: { Cookie: ownerCookie } })
  assert.equal(videoResponse.status, 200)
  assert.deepEqual(Buffer.from(await videoResponse.arrayBuffer()), mp4Bytes)
  result = await request(`/api/posts/${uploadedPost.id}/video`)
  assert.equal(result.response.status, 401)

  const invalidUploadBody = new FormData()
  invalidUploadBody.set('pageId', pageId)
  invalidUploadBody.set('title', 'Invalid upload')
  invalidUploadBody.set('caption', '')
  invalidUploadBody.set('comment', '')
  invalidUploadBody.set('scheduledAt', new Date(Date.now() + 60 * 60 * 1000).toISOString())
  invalidUploadBody.set('status', 'Draft')
  invalidUploadBody.append('video', new Blob([mp4Bytes], { type: 'video/mp4' }), 'not-a-video.txt')
  const invalidUploadResponse = await fetch(`${apiBase}/api/posts`, {
    method: 'POST',
    headers: { Cookie: ownerCookie },
    body: invalidUploadBody,
  })
  assert.equal(invalidUploadResponse.status, 400)

  const invalidSignatureBody = new FormData()
  invalidSignatureBody.set('pageId', pageId)
  invalidSignatureBody.set('title', 'Invalid MP4 signature')
  invalidSignatureBody.set('caption', '')
  invalidSignatureBody.set('comment', '')
  invalidSignatureBody.set('scheduledAt', new Date(Date.now() + 60 * 60 * 1000).toISOString())
  invalidSignatureBody.set('status', 'Draft')
  invalidSignatureBody.append('video', new Blob(['not an MP4 file'], { type: 'video/mp4' }), 'invalid.mp4')
  const invalidSignatureResponse = await fetch(`${apiBase}/api/posts`, {
    method: 'POST',
    headers: { Cookie: ownerCookie },
    body: invalidSignatureBody,
  })
  assert.equal(invalidSignatureResponse.status, 400)

  const scheduledUploadBody = new FormData()
  scheduledUploadBody.set('pageId', connectedPageId)
  scheduledUploadBody.set('title', 'Scheduled Facebook video')
  scheduledUploadBody.set('caption', 'The scheduled caption')
  scheduledUploadBody.set('comment', 'A comment that needs its own permission')
  scheduledUploadBody.set('scheduledAt', new Date(Date.now() + 1_500).toISOString())
  scheduledUploadBody.set('status', 'Scheduled')
  scheduledUploadBody.append('video', new Blob([mp4Bytes], { type: 'video/mp4' }), 'scheduled.mp4')
  const scheduledUploadResponse = await fetch(`${apiBase}/api/posts`, {
    method: 'POST',
    headers: { Cookie: ownerCookie },
    body: scheduledUploadBody,
  })
  const scheduledPost = await scheduledUploadResponse.json()
  assert.equal(scheduledUploadResponse.status, 201)
  let publishedPost
  for (let attempt = 0; attempt < 100; attempt += 1) {
    result = await request('/api/posts', { cookie: ownerCookie })
    publishedPost = result.data.posts.find((post) => post.id === scheduledPost.id)
    if (publishedPost?.status === 'Published' || publishedPost?.status === 'Failed') break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.equal(publishedPost?.status, 'Published')
  assert.equal(publishedPost.postUrl, 'https://www.facebook.com/page-001_video-001')
  assert.match(publishedPost.publishWarning, /pages_manage_engagement/)
  assert.ok(graphRequests.some((entry) => entry.pathname.endsWith('/test-meta-app-id/uploads')))
  assert.ok(graphRequests.some((entry) => entry.pathname.endsWith('/upload:mock-session-001')))
  assert.ok(graphRequests.some((entry) => entry.pathname.endsWith('/page-001/videos')))

  result = await request(`/api/posts/${uploadedPost.id}`, { method: 'DELETE', cookie: ownerCookie })
  assert.equal(result.response.status, 204)
  assert.equal(fs.existsSync(storedVideoPath), false)

  result = await request('/api/admin/invitations', { method: 'POST', cookie: ownerCookie })
  assert.equal(result.response.status, 201)
  const inviteToken = new URL(result.data.inviteUrl, 'http://localhost').searchParams.get('invite')
  assert.ok(inviteToken)

  result = await request('/api/auth/register', {
    method: 'POST',
    body: {
      email: 'admin@example.test',
      password: 'another long test password',
      inviteToken,
    },
  })
  assert.equal(result.response.status, 201)
  const adminCookie = sessionCookie(result.response)
  assert.equal(result.data.role, 'admin')

  result = await request('/api/admin/invitations', { method: 'POST', cookie: adminCookie })
  assert.equal(result.response.status, 403)
  result = await request('/api/pages', { cookie: adminCookie })
  assert.equal(result.data.pages.length, 2)

  await stopServer()
  await startServer()
  result = await request('/api/auth/login', {
    method: 'POST',
    body: { email: 'owner@example.test', password: 'a long test-only password 2026' },
  })
  assert.equal(result.response.status, 200)
  const restoredOwnerCookie = sessionCookie(result.response)
  result = await request('/api/posts', { cookie: restoredOwnerCookie })
  assert.equal(result.data.posts.length, 2)
  assert.equal(result.data.posts.find((post) => post.id === scheduledPost.id).status, 'Published')
  assert.equal(result.data.posts.find((post) => post.id === postIdForJsonPost).comment, 'Test follow-up comment')

  result = await request(`/api/meta/callback?state=${oauthState}&code=mock-code`, { cookie: ownerCookie, redirect: 'manual' })
  assert.equal(result.response.status, 400)

  result = await request(`/api/pages/${pageId}`, { method: 'DELETE', cookie: restoredOwnerCookie })
  assert.equal(result.data.cancelledPosts, 1)
  result = await request('/api/posts', { cookie: restoredOwnerCookie })
  assert.equal(result.data.posts.length, 2)
  const cancelledPost = result.data.posts.find((post) => post.pageName === 'Test Page')
  assert.equal(cancelledPost.status, 'Cancelled')
  assert.equal(result.data.posts.find((post) => post.id === scheduledPost.id).status, 'Published')
  result = await request('/api/pages', { cookie: restoredOwnerCookie })
  assert.equal(result.data.pages.length, 1)
  assert.equal(result.data.pages[0].metaPageId, 'page-001')

  result = await request('/api/auth/logout', { method: 'POST', cookie: restoredOwnerCookie })
  assert.equal(result.response.status, 204)
  result = await request('/api/auth/me', { cookie: restoredOwnerCookie })
  assert.equal(result.response.status, 401)
})
