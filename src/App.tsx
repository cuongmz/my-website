import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import {
  Activity,
  ArrowUpRight,
  CalendarDays,
  Check,
  ChevronDown,
  CircleHelp,
  Clock3,
  Copy,
  ExternalLink,
  FileVideo2,
  LayoutDashboard,
  Link2,
  LogOut,
  MessageCircle,
  Pencil,
  Plus,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles,
  Trash2,
  Users,
  UserRoundPlus,
  X,
} from 'lucide-react'
import './App.css'

type Channel = {
  id: string
  name: string
  team: string
  voice: string
  metaPageId?: string | null
  isConnected?: boolean
  connectedAt?: string | null
  tasks?: string[]
}

type MetaCandidate = { id: string; metaPageId: string; name: string; tasks: string[]; expiresAt: string }
type MetaStatus = { configured: boolean; missing: string[]; connectedPages: number; redirectUri: string; graphVersion: string }
const metaResultMessages: Record<string, string> = {
  select: 'Facebook đã xác thực. Chọn các Page muốn thêm vào workspace.',
  empty: 'Đăng nhập Facebook thành công nhưng không tìm thấy Page nào bạn có quyền quản lý.',
  cancelled: 'Bạn đã hủy kết nối Facebook.',
  error: 'Không thể hoàn tất kết nối Facebook. Kiểm tra cấu hình ứng dụng Meta rồi thử lại.',
}

type PostStatus = 'Draft' | 'Scheduled' | 'Publishing' | 'Published' | 'Failed' | 'Cancelled'

type ScheduledPost = {
  id: string
  pageId: string
  title: string
  caption: string
  videoName: string
  comment: string
  scheduledAt: string
  status: PostStatus
  postUrl?: string | null
  publishError?: string | null
  publishWarning?: string | null
  videoUrl?: string | null
  videoSizeBytes?: number | null
  pageName?: string
  pageTeam?: string
}

type NewPost = Omit<ScheduledPost, 'id'> & { videoFile: File | null }

const maxVideoSizeBytes = 5_000_000_000
const apiBaseUrl = (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/+$/, '') ?? ''

function apiUrl(path: string) {
  if (!apiBaseUrl) return path
  return `${apiBaseUrl}${path}`
}

function resolveApiUrl(value?: string | null) {
  if (!value) return undefined
  if (/^https?:\/\//i.test(value)) return value
  return apiUrl(value)
}

type Section = 'overview' | 'pages' | 'calendar' | 'settings'
type SessionInfo = {
  user: { id: string; email: string }
  workspace: { id: string; name: string }
  role: 'owner' | 'admin'
}

class ApiError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function apiRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    credentials: 'same-origin',
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  })
  if (!response.ok) {
    const contentType = response.headers.get('content-type') ?? ''
    const detail = contentType.includes('application/json')
      ? await response.json() as { error?: string }
      : { error: await response.text() }
    throw new ApiError(detail.error || 'Yêu cầu không thành công.', response.status)
  }
  if (response.status === 204) return undefined as T
  return await response.json() as T
}

function uploadRequest<T>(url: string, body: FormData, onProgress: (percentage: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest()
    request.open('POST', url)
    request.withCredentials = true
    request.upload.addEventListener('progress', (event) => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100))
    })
    request.addEventListener('load', () => {
      const contentType = request.getResponseHeader('content-type') ?? ''
      let payload: unknown
      try {
        payload = contentType.includes('application/json') ? JSON.parse(request.responseText) : request.responseText
      } catch {
        reject(new Error('Máy chủ trả về dữ liệu không hợp lệ.'))
        return
      }
      if (request.status < 200 || request.status >= 300) {
        const detail = typeof payload === 'object' && payload !== null && 'error' in payload
          ? (payload as { error?: string }).error
          : undefined
        reject(new ApiError(detail || 'Yêu cầu không thành công.', request.status))
        return
      }
      resolve(payload as T)
    })
    request.addEventListener('error', () => reject(new Error('Tải video bị gián đoạn. Hãy thử lại.')))
    request.addEventListener('abort', () => reject(new Error('Tải video đã bị hủy.')))
    request.send(body)
  })
}

function localDateKey(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : 'Có lỗi không xác định.'
}

function LoadingScreen() {
  return <main className="auth-shell"><div className="auth-card"><div className="brand-symbol"><Sparkles size={19} /></div><h1>Đang kiểm tra phiên đăng nhập</h1><p>Kết nối an toàn với Huddle Studio...</p></div></main>
}

function AuthScreen({
  initialized,
  serviceError,
  onAuthenticated,
}: {
  initialized: boolean
  serviceError: string
  onAuthenticated: (session: SessionInfo) => void
}) {
  const inviteToken = new URLSearchParams(window.location.search).get('invite') ?? ''
  const firstOwner = !initialized && !inviteToken
  const joining = Boolean(inviteToken)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [workspaceName, setWorkspaceName] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      const session = await apiRequest<SessionInfo>(apiUrl(firstOwner || joining ? '/api/auth/register' : '/api/auth/login'), {
        method: 'POST',
        body: JSON.stringify({
          email,
          password,
          ...(firstOwner ? { workspaceName } : {}),
          ...(joining ? { inviteToken } : {}),
        }),
      })
      window.history.replaceState(null, '', '/')
      onAuthenticated(session)
    } catch (submitError) {
      setError(errorText(submitError))
    } finally {
      setBusy(false)
    }
  }

  const heading = firstOwner ? 'Tạo workspace của bạn' : joining ? 'Tham gia workspace' : 'Đăng nhập Huddle'
  const submitLabel = firstOwner ? 'Tạo tài khoản owner' : joining ? 'Tham gia với tư cách admin' : 'Đăng nhập'

  return (
    <main className="auth-shell">
      <section className="auth-card">
        <div className="auth-brand"><div className="brand-symbol"><Sparkles size={19} /></div><div><strong>Huddle</strong><span>STUDIO</span></div></div>
        <p className="overline">QUẢN LÝ NỘI DUNG THỂ THAO</p>
        <h1>{heading}</h1>
        <p className="auth-description">{firstOwner ? 'Tài khoản đầu tiên sẽ trở thành owner và có thể mời admin khác.' : joining ? 'Tạo tài khoản để tham gia workspace được mời.' : 'Đăng nhập để quản lý Pages và lịch nội dung của workspace.'}</p>
        {serviceError && <div className="auth-error" role="alert">{serviceError} Hãy chạy web và API bằng <code>npm run dev</code>.</div>}
        {error && <div className="auth-error" role="alert">{error}</div>}
        <form className="auth-form" onSubmit={submit}>
          <label className="field-label">Email
            <input autoComplete="email" type="email" required maxLength={254} value={email} onChange={(event) => setEmail(event.target.value)} placeholder="ban@example.com" />
          </label>
          <label className="field-label">Mật khẩu
            <input autoComplete={firstOwner || joining ? 'new-password' : 'current-password'} type="password" required minLength={firstOwner || joining ? 12 : 1} maxLength={256} value={password} onChange={(event) => setPassword(event.target.value)} placeholder={firstOwner || joining ? 'Ít nhất 12 ký tự' : 'Mật khẩu của bạn'} />
          </label>
          {firstOwner && <label className="field-label">Tên workspace
            <input required minLength={2} maxLength={80} value={workspaceName} onChange={(event) => setWorkspaceName(event.target.value)} placeholder="Ví dụ: Football Media Team" />
          </label>}
          <button className="button button-primary auth-submit" disabled={busy}>{busy ? 'Đang xử lý...' : submitLabel}</button>
        </form>
        <div className="auth-footnote"><ShieldCheck size={15} />Mật khẩu được băm trên máy chủ. Không dùng chung mật khẩu Facebook.</div>
        {initialized && !joining && <p className="invite-hint">Chỉ admin được mời mới có thể tạo tài khoản mới.</p>}
      </section>
    </main>
  )
}

function getLocalDateTime() {
  const date = new Date(Date.now() + 60 * 60 * 1000)
  date.setMinutes(Math.ceil(date.getMinutes() / 15) * 15, 0, 0)
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  return local.toISOString().slice(0, 16)
}

function displayDate(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? 'Chưa đặt lịch'
    : new Intl.DateTimeFormat('vi-VN', {
        weekday: 'short',
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      }).format(date)
}

function App() {
  const metaResult = new URLSearchParams(window.location.search).get('meta')
  const [session, setSession] = useState<SessionInfo | null>(null)
  const [authLoading, setAuthLoading] = useState(true)
  const [setupInitialized, setSetupInitialized] = useState(false)
  const [authError, setAuthError] = useState('')
  const [section, setSection] = useState<Section>(metaResult === 'select' ? 'pages' : 'overview')
  const [channels, setChannels] = useState<Channel[]>([])
  const [posts, setPosts] = useState<ScheduledPost[]>([])
  const [metaStatus, setMetaStatus] = useState<MetaStatus>({ configured: false, missing: [], connectedPages: 0, redirectUri: '', graphVersion: 'v27.0' })
  const [candidates, setCandidates] = useState<MetaCandidate[]>([])
  const [modal, setModal] = useState<'page' | 'post' | null>(null)
  const [editingPage, setEditingPage] = useState<Channel | null>(null)
  const [selectedDate, setSelectedDate] = useState(() => {
    const now = new Date()
    return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
  })
  const [search, setSearch] = useState('')
  const [notice, setNotice] = useState(() => metaResult ? metaResultMessages[metaResult] ?? 'Đã quay về từ Facebook.' : '')

  useEffect(() => {
    if (metaResult) window.history.replaceState(null, '', window.location.pathname)
  }, [metaResult])

  useEffect(() => {
    let active = true
    apiRequest<SessionInfo>(apiUrl('/api/auth/me'))
      .then((currentSession) => {
        if (active) {
          setSession(currentSession)
          setSetupInitialized(true)
        }
      })
      .catch(async (error: unknown) => {
        if (!(error instanceof ApiError) || error.status !== 401) {
          if (active) setAuthError(errorText(error))
          return
        }
        try {
          const setup = await apiRequest<{ initialized: boolean }>(apiUrl('/api/auth/setup-status'))
          if (active) setSetupInitialized(setup.initialized)
        } catch (setupError) {
          if (active) setAuthError(errorText(setupError))
        }
      })
      .finally(() => {
        if (active) setAuthLoading(false)
      })
    return () => { active = false }
  }, [])

  useEffect(() => {
    if (!session) return
    let active = true
    Promise.all([
      apiRequest<{ pages: Channel[] }>(apiUrl('/api/pages')),
      apiRequest<{ posts: ScheduledPost[] }>(apiUrl('/api/posts')),
      apiRequest<MetaStatus>(apiUrl('/api/meta/status')),
      apiRequest<{ candidates: MetaCandidate[] }>(apiUrl('/api/meta/candidates')),
    ])
      .then(([pageData, postData, statusData, candidateData]) => {
        if (!active) return
        setChannels(pageData.pages)
        setPosts(postData.posts)
        setMetaStatus(statusData)
        setCandidates(candidateData.candidates)
      })
      .catch((error: unknown) => {
        if (!active) return
        if (error instanceof ApiError && error.status === 401) {
          setSession(null)
          setAuthError('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.')
        } else {
          setNotice(errorText(error))
        }
      })
    return () => { active = false }
  }, [session])

  const upcomingPosts = useMemo(
    () =>
      posts
        .filter((post) => post.status === 'Scheduled')
        .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt)),
    [posts],
  )

  const datePosts = useMemo(
    () =>
      posts
        .filter((post) => localDateKey(post.scheduledAt) === selectedDate)
        .filter((post) => {
          const pageName = channels.find((channel) => channel.id === post.pageId)?.name ?? ''
          return `${post.title} ${post.caption} ${pageName || post.pageName || ''}`.toLowerCase().includes(search.toLowerCase())
        })
        .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt)),
    [channels, posts, search, selectedDate],
  )

  async function addChannel(channel: Omit<Channel, 'id'>) {
    try {
      const saved = await apiRequest<Channel>(apiUrl('/api/pages'), { method: 'POST', body: JSON.stringify(channel) })
      setChannels((current) => [saved, ...current])
      setModal(null)
      setSection('pages')
      setNotice('Đã lưu cấu hình Page vào workspace. Chưa kết nối Facebook.')
    } catch (error) {
      setNotice(errorText(error))
    }
  }

  async function updateChannel(channelId: string, changes: Omit<Channel, 'id'>) {
    try {
      const updated = await apiRequest<Pick<Channel, 'id' | 'name' | 'team' | 'voice'>>(apiUrl(`/api/pages/${channelId}`), {
        method: 'PUT',
        body: JSON.stringify(changes),
      })
      setChannels((current) => current.map((channel) => channel.id === channelId ? { ...channel, ...updated } : channel))
      setEditingPage(null)
      setModal(null)
      setNotice('Đã cập nhật cấu hình đội bóng cho Page.')
    } catch (error) {
      setNotice(errorText(error))
    }
  }

  async function removeChannel(channelId: string) {
    const channel = channels.find((item) => item.id === channelId)
    if (!channel || !window.confirm(`Gỡ "${channel.name}" khỏi tool? Token đã lưu sẽ bị xóa, bài chưa đăng bị hủy và lịch sử được giữ lại. Quyền ứng dụng trên Facebook có thể cần gỡ riêng trong cài đặt Meta.`)) return
    try {
      const result = await apiRequest<{ cancelledPosts: number }>(apiUrl(`/api/pages/${channelId}`), { method: 'DELETE' })
      setChannels((current) => current.filter((item) => item.id !== channelId))
      setPosts((current) => current.map((post) =>
        post.pageId === channelId && (post.status === 'Draft' || post.status === 'Scheduled')
          ? { ...post, status: 'Cancelled' }
          : post,
      ))
      const [pageData, statusData] = await Promise.all([
        apiRequest<{ pages: Channel[] }>(apiUrl('/api/pages')),
        apiRequest<MetaStatus>(apiUrl('/api/meta/status')),
      ])
      setChannels(pageData.pages)
      setMetaStatus(statusData)
      setNotice(`Đã gỡ Page và hủy ${result.cancelledPosts} bài chưa đăng. Page Facebook không bị xóa.`)
    } catch (error) {
      setNotice(errorText(error))
    }
  }

  async function addPost(post: NewPost, onProgress: (percentage: number) => void): Promise<boolean> {
    try {
      const body = new FormData()
      body.append('pageId', post.pageId)
      body.append('title', post.title)
      body.append('caption', post.caption)
      body.append('videoName', post.videoFile?.name ?? post.videoName)
      body.append('comment', post.comment)
      body.append('scheduledAt', new Date(post.scheduledAt).toISOString())
      body.append('status', post.status)
      if (post.videoFile) body.append('video', post.videoFile, post.videoFile.name)
      const saved = await uploadRequest<ScheduledPost>(apiUrl('/api/posts'), body, onProgress)
      setPosts((current) => [...current, saved])
      setModal(null)
      setSection('calendar')
      setSelectedDate(localDateKey(saved.scheduledAt))
      setNotice(saved.status === 'Scheduled'
        ? 'Đã lưu lịch. Máy chủ sẽ tự đăng nếu Page đã kết nối đủ quyền và ứng dụng đang chạy.'
        : 'Đã lưu bản nháp trên máy chủ.')
      return true
    } catch (error) {
      setNotice(errorText(error))
      return false
    }
  }

  async function removePost(postId: string) {
    try {
      await apiRequest<void>(apiUrl(`/api/posts/${postId}`), { method: 'DELETE' })
      setPosts((current) => current.filter((post) => post.id !== postId))
      setNotice('Đã xóa bài khỏi lịch.')
    } catch (error) {
      setNotice(errorText(error))
    }
  }

  async function signOut() {
    try {
      await apiRequest<void>(apiUrl('/api/auth/logout'), { method: 'POST' })
      setSession(null)
      setSetupInitialized(true)
      setChannels([])
      setPosts([])
      setSection('overview')
    } catch (error) {
      setNotice(errorText(error))
    }
  }

  async function createInvitation() {
    const result = await apiRequest<{ inviteUrl: string }>(apiUrl('/api/admin/invitations'), { method: 'POST' })
    const inviteUrl = new URL(result.inviteUrl, window.location.origin)
    const basePath = import.meta.env.BASE_URL.replace(/\/+$/, '')
    if (basePath) inviteUrl.pathname = `${basePath}/`
    return inviteUrl.toString()
  }

  async function connectCandidates(candidateIds: string[]): Promise<boolean> {
    try {
      await apiRequest<{ pages: Channel[] }>(apiUrl('/api/meta/connect-pages'), {
        method: 'POST',
        body: JSON.stringify({ candidateIds }),
      })
      const [pageData, candidateData, statusData] = await Promise.all([
        apiRequest<{ pages: Channel[] }>(apiUrl('/api/pages')),
        apiRequest<{ candidates: MetaCandidate[] }>(apiUrl('/api/meta/candidates')),
        apiRequest<MetaStatus>(apiUrl('/api/meta/status')),
      ])
      setChannels(pageData.pages)
      setCandidates(candidateData.candidates)
      setMetaStatus(statusData)
      setNotice('Đã kết nối các Page đã chọn. Hãy chỉnh thông tin đội bóng trước khi lên nội dung.')
      return true
    } catch (error) {
      setNotice(errorText(error))
      return false
    }
  }

  function openPageModal(page?: Channel) {
    setEditingPage(page ?? null)
    setModal('page')
  }

  function openPostModal() {
    setModal('post')
  }

  function handleAuthenticated(nextSession: SessionInfo) {
    setSession(nextSession)
    setSetupInitialized(true)
    setAuthError('')
  }

  if (authLoading) return <LoadingScreen />
  if (!session) {
    return <AuthScreen initialized={setupInitialized} serviceError={authError} onAuthenticated={handleAuthenticated} />
  }

  const pageCount = channels.length
  const scheduledCount = upcomingPosts.length

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-symbol"><Sparkles size={19} strokeWidth={2.2} /></div>
          <div><strong>Huddle</strong><span>STUDIO</span></div>
        </div>

        <div className="workspace-picker">
          <div className="workspace-avatar">H</div>
          <div className="workspace-name"><strong>{session.workspace.name}</strong><span>{session.role === 'owner' ? 'Workspace owner' : 'Workspace admin'}</span></div>
          <ChevronDown size={15} />
        </div>

        <span className="nav-label">WORKSPACE</span>
        <nav className="nav-list" aria-label="Điều hướng chính">
          <button className={`nav-link ${section === 'overview' ? 'selected' : ''}`} onClick={() => setSection('overview')}><LayoutDashboard size={17} />Tổng quan</button>
          <button className={`nav-link ${section === 'pages' ? 'selected' : ''}`} onClick={() => setSection('pages')}><Users size={17} />Pages & đội bóng<span className="nav-count">{pageCount}</span></button>
          <button className={`nav-link ${section === 'calendar' ? 'selected' : ''}`} onClick={() => setSection('calendar')}><CalendarDays size={17} />Lịch đăng<span className="nav-count">{scheduledCount}</span></button>
        </nav>

        <span className="nav-label integrations-label">TÀI KHOẢN</span>
        <nav className="nav-list">
          <button className={`nav-link ${section === 'settings' ? 'selected' : ''}`} onClick={() => setSection('settings')}><Settings2 size={17} />Kết nối & cài đặt</button>
        </nav>

        <div className="sidebar-bottom">
          <div className="help-card"><CircleHelp size={17} /><div><strong>Cần trợ giúp?</strong><span>Hướng dẫn thiết lập</span></div><ArrowUpRight size={14} /></div>
          <div className="user-card"><div className="user-avatar">{session.user.email.slice(0, 1).toUpperCase()}</div><div><strong>{session.user.email}</strong><span>{session.role === 'owner' ? 'Owner' : 'Admin'}</span></div></div>
        </div>
      </aside>

      <main className="main-content">
        <header className="topbar">
          <div className="breadcrumb"><span>Workspace</span><span className="crumb-slash">/</span><strong>{sectionTitle(section)}</strong></div>
          <div className="topbar-right">
            <span className="prototype-indicator"><i />BẢN THỬ NGHIỆM</span>
            <button className="top-icon" aria-label="Hoạt động"><Activity size={18} /></button>
            <button className="logout-button" onClick={signOut}><LogOut size={14} />Đăng xuất</button>
          </div>
        </header>

        <div className="page-content">
          {notice && <div className="notice" role="status"><Check size={16} />{notice}<button onClick={() => setNotice('')} aria-label="Đóng thông báo"><X size={15} /></button></div>}

          {section === 'overview' && (
            <Overview
              channels={channels}
              posts={upcomingPosts}
              connectedCount={metaStatus.connectedPages}
              onAddPage={() => openPageModal()}
              onAddPost={openPostModal}
              onNavigate={setSection}
              onRemovePage={removeChannel}
              onEditPage={openPageModal}
            />
          )}
          {section === 'pages' && (
            <PagesView channels={channels} candidates={candidates} onAdd={() => openPageModal()} onEdit={openPageModal} onRemove={removeChannel} onConnect={connectCandidates} />
          )}
          {section === 'calendar' && (
            <CalendarView
              channels={channels}
              date={selectedDate}
              onDateChange={setSelectedDate}
              posts={datePosts}
              search={search}
              onSearch={setSearch}
              onAdd={openPostModal}
              onRemovePost={removePost}
            />
          )}
          {section === 'settings' && <SettingsView role={session.role} metaStatus={metaStatus} onCreateInvite={createInvitation} />}
        </div>
      </main>

      {modal === 'page' && <PageModal key={editingPage?.id ?? 'new'} initialPage={editingPage} onClose={() => { setModal(null); setEditingPage(null) }} onSave={editingPage ? (values) => updateChannel(editingPage.id, values) : addChannel} />}
      {modal === 'post' && <PostModal channels={channels} onClose={() => setModal(null)} onSave={addPost} />}
    </div>
  )
}

function sectionTitle(section: Section) {
  return { overview: 'Tổng quan', pages: 'Pages & đội bóng', calendar: 'Lịch đăng', settings: 'Kết nối & cài đặt' }[section]
}

function Overview({
  channels,
  posts,
  connectedCount,
  onAddPage,
  onAddPost,
  onNavigate,
  onRemovePage,
  onEditPage,
}: {
  channels: Channel[]
  posts: ScheduledPost[]
  connectedCount: number
  onAddPage: () => void
  onAddPost: () => void
  onNavigate: (section: Section) => void
  onRemovePage: (id: string) => void
  onEditPage: (page: Channel) => void
}) {
  return (
    <>
      <div className="welcome-row">
        <div><p className="overline">THỨC DẬY CÙNG NGÀY THI ĐẤU</p><h1>Chào mừng đến Huddle</h1><p className="welcome-copy">Quản lý nội dung video cho mọi đội bóng và Fanpage của bạn, tất cả ở một nơi.</p></div>
        <button className="button button-primary" onClick={onAddPost}><Plus size={17} />Tạo bài mới</button>
      </div>

      <div className="setup-callout">
        <div className="callout-icon"><ShieldCheck size={20} /></div>
        <div className="callout-content"><strong>{connectedCount > 0 ? `${connectedCount} Facebook Page đã kết nối` : 'Bắt đầu an toàn — kết nối Page qua Meta'}</strong><p>Mỗi admin tự đăng nhập Meta và chỉ chọn những Page họ có quyền quản lý; token không lưu trong trình duyệt.</p></div>
        <button className="button button-dark" onClick={() => onNavigate('settings')}>Xem các bước <ArrowUpRight size={15} /></button>
      </div>

      <div className="stat-grid">
        <StatCard label="PAGES ĐÃ THÊM" value={channels.length} icon={<Users size={18} />} detail="Cấu hình trong workspace" />
        <StatCard label="BÀI ĐANG LÊN LỊCH" value={posts.length} icon={<CalendarDays size={18} />} detail="Sắp tới trên lịch" />
        <StatCard label="VIDEO ĐÃ ĐĂNG" value="—" icon={<FileVideo2 size={18} />} detail={connectedCount ? 'Đã kết nối Page' : 'Chưa kết nối Facebook'} />
        <StatCard label="TRẠNG THÁI HỆ THỐNG" value="Demo" icon={<Activity size={18} />} detail="Chưa chạy dịch vụ nền 24/7" />
      </div>

      <div className="dashboard-grid">
        <section className="surface pages-panel">
          <div className="surface-heading"><div><h2>Pages & đội bóng</h2><p>Mỗi Page có cấu hình nội dung riêng</p></div><button className="text-button" onClick={() => onNavigate('pages')}>Xem tất cả <ArrowUpRight size={14} /></button></div>
          {channels.length === 0 ? (
            <EmptyState icon={<Users size={20} />} title="Chưa thêm Page nào" detail="Thêm Page và gắn đội bóng để bắt đầu cấu hình nội dung." action="Thêm Page" onClick={onAddPage} />
          ) : <ChannelList channels={channels.slice(0, 4)} onEdit={onEditPage} onRemove={onRemovePage} />}
        </section>

        <section className="surface upcoming-panel">
          <div className="surface-heading"><div><h2>Sắp đăng</h2><p>Các bài tiếp theo trong hàng đợi</p></div><button className="round-add" onClick={onAddPost} aria-label="Tạo bài"><Plus size={17} /></button></div>
          {posts.length === 0 ? (
            <EmptyState icon={<Clock3 size={20} />} title="Lịch đăng đang trống" detail="Các bài đã lên lịch sẽ hiện ở đây." action="Tạo bài" onClick={onAddPost} />
          ) : (
            <div className="upcoming-list">{posts.slice(0, 4).map((post) => {
              const channel = channels.find((item) => item.id === post.pageId)
              return <article className="upcoming-item" key={post.id}><div className="date-tile"><strong>{new Date(post.scheduledAt).getDate()}</strong><span>{new Intl.DateTimeFormat('vi-VN', { month: 'short' }).format(new Date(post.scheduledAt))}</span></div><div className="upcoming-info"><strong>{post.title}</strong><span>{channel?.name ?? 'Page đã gỡ'}</span><small><Clock3 size={12} />{displayDate(post.scheduledAt)}</small></div><StatusBadge status={post.status} /></article>
            })}</div>
          )}
        </section>
      </div>
      <div className="footer-note"><ShieldCheck size={14} />Page và lịch đã được lưu trên máy chủ cục bộ. Tự động đăng video/bình luận chưa được bật.</div>
    </>
  )
}

function StatCard({ label, value, icon, detail }: { label: string; value: string | number; icon: ReactNode; detail: string }) {
  return <article className="stat-card"><div className="stat-top"><span>{label}</span><div className="stat-icon">{icon}</div></div><strong className="stat-value">{value}</strong><p>{detail}</p></article>
}

function PagesView({
  channels,
  candidates,
  onAdd,
  onEdit,
  onRemove,
  onConnect,
}: {
  channels: Channel[]
  candidates: MetaCandidate[]
  onAdd: () => void
  onEdit: (page: Channel) => void
  onRemove: (id: string) => void
  onConnect: (candidateIds: string[]) => Promise<boolean>
}) {
  return (
    <>
      <div className="welcome-row compact"><div><p className="overline">CHANNEL MANAGEMENT</p><h1>Pages & đội bóng</h1><p className="welcome-copy">Thiết lập tông giọng và thông tin riêng cho từng đội.</p></div><button className="button button-primary" onClick={onAdd}><Plus size={17} />Thêm Page</button></div>
      {candidates.length > 0 && <MetaCandidatePicker candidates={candidates} onConnect={onConnect} />}
      <div className="surface full-panel">
        <div className="surface-heading"><div><h2>Danh sách Page</h2><p>{channels.length} Page trong workspace</p></div><span className="connection-pill"><i />Meta: {channels.filter((channel) => channel.isConnected).length} đã kết nối</span></div>
        {channels.length ? <ChannelList channels={channels} onEdit={onEdit} onRemove={onRemove} /> : <EmptyState icon={<Users size={20} />} title="Chưa có Page trong workspace" detail="Kết nối Meta hoặc thêm cấu hình Page để bắt đầu." action="Thêm cấu hình Page" onClick={onAdd} />}
      </div>
    </>
  )
}

function MetaCandidatePicker({ candidates, onConnect }: { candidates: MetaCandidate[]; onConnect: (ids: string[]) => Promise<boolean> }) {
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [connecting, setConnecting] = useState(false)

  async function connectSelected() {
    setConnecting(true)
    try {
      if (await onConnect(selectedIds)) setSelectedIds([])
    } finally {
      setConnecting(false)
    }
  }

  return <section className="surface candidate-panel">
    <div className="surface-heading"><div><h2>Chọn Page để thêm</h2><p>{candidates.length} Page Facebook bạn có thể kết nối · lựa chọn hết hạn sau 10 phút</p></div><span className="connection-pill"><i />Chọn thủ công</span></div>
    <div className="candidate-list">{candidates.map((candidate) => {
      const canPublish = candidate.tasks.includes('CREATE_CONTENT')
      return <label className={`candidate-row ${canPublish ? '' : 'unavailable'}`} key={candidate.id}>
        <input type="checkbox" disabled={!canPublish} checked={selectedIds.includes(candidate.id)} onChange={(event) => setSelectedIds((current) => event.target.checked ? [...current, candidate.id] : current.filter((id) => id !== candidate.id))} />
        <span className="candidate-avatar">{candidate.name.slice(0, 1).toUpperCase()}</span>
        <span className="candidate-info"><strong>{candidate.name}</strong><small>Page ID: {candidate.metaPageId}</small></span>
        <span className="candidate-tasks">{canPublish ? candidate.tasks.join(', ') : 'Cần quyền CREATE_CONTENT'}</span>
      </label>
    })}</div>
    <div className="candidate-footer"><span>Chỉ chọn Page bạn dự định quản lý bằng tool.</span><button className="button button-primary" disabled={selectedIds.length === 0 || connecting} onClick={connectSelected}><Check size={15} />{connecting ? 'Đang kết nối...' : `Kết nối ${selectedIds.length} Page`}</button></div>
  </section>
}

function ChannelList({ channels, onEdit, onRemove }: { channels: Channel[]; onEdit: (page: Channel) => void; onRemove: (id: string) => void }) {
  return <div className="channel-list">{channels.map((channel) => <article className="channel-row" key={channel.id}><div className="channel-avatar">{channel.name.slice(0, 1).toUpperCase()}</div><div className="channel-main"><strong>{channel.name}</strong><span>{channel.team || 'Chưa chọn đội'}{channel.metaPageId ? ` · ID ${channel.metaPageId}` : ''}</span></div><div className="channel-style"><span>GIỌNG ĐIỆU</span><strong>{channel.voice || 'Chưa cấu hình'}</strong></div><span className={`connection-pill ${channel.isConnected ? 'connected' : ''}`}><i />{channel.isConnected ? 'Đã kết nối Meta' : 'Chưa kết nối'}</span><button className="icon-action" onClick={() => onEdit(channel)} aria-label={`Sửa ${channel.name}`} title="Sửa cấu hình Page"><Pencil size={15} /></button><button className="icon-action danger" onClick={() => onRemove(channel.id)} aria-label={`Gỡ ${channel.name}`} title="Gỡ Page"><Trash2 size={16} /></button></article>)}</div>
}

function CalendarView({
  channels,
  date,
  onDateChange,
  posts,
  search,
  onSearch,
  onAdd,
  onRemovePost,
}: {
  channels: Channel[]
  date: string
  onDateChange: (date: string) => void
  posts: ScheduledPost[]
  search: string
  onSearch: (value: string) => void
  onAdd: () => void
  onRemovePost: (id: string) => void
}) {
  return (
    <>
      <div className="welcome-row compact"><div><p className="overline">PUBLISHING CALENDAR</p><h1>Lịch đăng nội dung</h1><p className="welcome-copy">Chọn ngày để xem từng Page đăng video nào và bình luận gì.</p></div><button className="button button-primary" onClick={onAdd}><Plus size={17} />Lên lịch bài</button></div>
      <section className="surface calendar-surface">
        <div className="calendar-toolbar"><label className="date-picker-label"><CalendarDays size={17} /><input type="date" value={date} onChange={(event) => onDateChange(event.target.value)} /></label><label className="search-box"><Search size={16} /><input placeholder="Tìm bài viết hoặc Page..." value={search} onChange={(event) => onSearch(event.target.value)} /></label></div>
        <div className="selected-day"><div><span>NGÀY ĐANG XEM</span><h2>{new Intl.DateTimeFormat('vi-VN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(`${date}T12:00:00`))}</h2></div><span className="post-count">{posts.length} bài</span></div>
        {posts.length === 0 ? <EmptyState icon={<CalendarDays size={20} />} title="Chưa có bài nào trong ngày này" detail="Bài đã lên lịch sẽ hiển thị kèm Page, giờ đăng, video, bình luận và link sau khi đăng thành công." action="Lên lịch bài đầu tiên" onClick={onAdd} /> : (
          <div className="calendar-post-list">{posts.map((post) => {
            const channel = channels.find((item) => item.id === post.pageId)
            return <article className="calendar-post" key={post.id}>
              <div className="post-time">{new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit' }).format(new Date(post.scheduledAt))}</div>
              <div className="timeline-dot" />
              <div className="calendar-card">
                <div className="calendar-card-header"><div className="calendar-page"><div className="mini-avatar">{(channel?.name ?? post.pageName ?? '?').slice(0, 1)}</div><div><strong>{channel?.name ?? post.pageName ?? 'Page đã gỡ'}</strong><span>{channel?.team ?? post.pageTeam ?? 'Không có đội gắn với Page'}</span></div></div><StatusBadge status={post.status} /></div>
                <h3>{post.title}</h3>
                <p className="calendar-caption">{post.caption || 'Chưa có caption.'}</p>
                {post.publishError && <p className="publish-message error">{post.publishError}</p>}
                {post.publishWarning && <p className="publish-message warning">{post.publishWarning}</p>}
                {post.videoUrl && <video className="calendar-video-preview" controls preload="metadata" src={resolveApiUrl(post.videoUrl)}>Trình duyệt không hỗ trợ phát video.</video>}
                <div className="post-meta">
                  <span><FileVideo2 size={14} />{post.videoName || 'Chưa đính kèm video'}</span>
                  {post.comment && <span><MessageCircle size={14} />Bình luận: {post.comment}</span>}
                </div>
                <div className="calendar-card-footer">{post.postUrl ? <a href={post.postUrl} target="_blank" rel="noreferrer"><ExternalLink size={14} />Mở bài đã đăng</a> : <span className="no-link"><Link2 size={14} />Link sẽ có sau khi đăng thành công</span>}{(post.status === 'Draft' || post.status === 'Scheduled') && <button className="icon-action danger" onClick={() => onRemovePost(post.id)} title="Xóa khỏi lịch" aria-label="Xóa bài khỏi lịch"><Trash2 size={15} /></button>}</div>
              </div>
            </article>
          })}</div>
        )}
      </section>
    </>
  )
}

function SettingsView({ role, metaStatus, onCreateInvite }: { role: SessionInfo['role']; metaStatus: MetaStatus; onCreateInvite: () => Promise<string> }) {
  const [inviteUrl, setInviteUrl] = useState('')
  const [inviteMessage, setInviteMessage] = useState('')
  const [creatingInvite, setCreatingInvite] = useState(false)

  async function createInvite() {
    setCreatingInvite(true)
    setInviteMessage('')
    try {
      setInviteUrl(await onCreateInvite())
      setInviteMessage('Link có hiệu lực 7 ngày và chỉ dùng một lần. Gửi riêng cho admin tin cậy.')
    } catch (error) {
      setInviteMessage(errorText(error))
    } finally {
      setCreatingInvite(false)
    }
  }

  async function copyInvite() {
    try {
      await navigator.clipboard.writeText(inviteUrl)
      setInviteMessage('Đã sao chép lời mời.')
    } catch {
      setInviteMessage('Không thể tự sao chép. Hãy chọn và sao chép link thủ công.')
    }
  }

  return (
    <>
      <div className="welcome-row compact"><div><p className="overline">SETUP GUIDE</p><h1>Kết nối & cài đặt</h1><p className="welcome-copy">Những gì cần thiết để đưa tool từ bản thử nghiệm lên vận hành.</p></div></div>
      <section className="surface invite-panel">
        <div className="surface-heading"><div><h2>Admin workspace</h2><p>Mời người quản trị tin cậy tham gia cùng workspace.</p></div><UserRoundPlus size={19} /></div>
        {role === 'owner' ? <div className="invite-controls">
          <button className="button button-primary" onClick={createInvite} disabled={creatingInvite}><Plus size={15} />{creatingInvite ? 'Đang tạo...' : 'Tạo link mời admin'}</button>
          {inviteUrl && <div className="invite-link-row"><input readOnly value={inviteUrl} aria-label="Link mời admin" /><button className="button button-outline" onClick={copyInvite}><Copy size={14} />Sao chép</button></div>}
          {inviteMessage && <p className="invite-message" role="status">{inviteMessage}</p>}
        </div> : <p className="invite-message">Chỉ owner của workspace mới được tạo link mời.</p>}
      </section>
      <section className="surface meta-connection-panel">
        <div className="surface-heading"><div><h2>Kết nối Facebook Pages</h2><p>{metaStatus.connectedPages} Page đang kết nối với workspace</p></div><div className={`meta-status-mark ${metaStatus.configured ? 'ready' : ''}`}><i />{metaStatus.configured ? 'Sẵn sàng OAuth' : 'Chưa cấu hình'}</div></div>
        <div className="meta-connect-body">
          <div className="meta-connect-copy">
            <strong>Admin sẽ tự đăng nhập Facebook</strong>
            <p>Facebook chỉ trả về Pages được admin cấp quyền. Bạn sẽ chọn cụ thể Page nào được thêm; token không gửi xuống trình duyệt.</p>
            <span>Callback URL cần khai báo trong Meta App: <code>{metaStatus.redirectUri}</code></span>
          </div>
          {metaStatus.configured
            ? <a className="button button-primary" href={apiUrl('/api/meta/connect')}><Link2 size={15} />Đăng nhập Facebook</a>
            : <button className="button button-outline" disabled title={`Thiếu ${metaStatus.missing.join(', ')}`}><Link2 size={15} />Hoàn tất cấu hình để kết nối</button>}
        </div>
        {!metaStatus.configured && <div className="inline-warning"><ShieldCheck size={15} />Cần điền {metaStatus.missing.join(', ')} vào file .env.local rồi khởi động lại app. Hướng dẫn ở README; tuyệt đối không gửi App Secret hoặc encryption key vào chat.</div>}
      </section>
      <div className="surface setup-list">
        <SetupStep number="01" title="Tạo ứng dụng Meta Developer" detail="Tạo App và bật Facebook Login. Khai báo đúng callback URL ở trên trong Valid OAuth Redirect URIs." badge="CẦN THỰC HIỆN" />
        <SetupStep number="02" title="Quyền và vai trò thử nghiệm" detail="Luồng kết nối yêu cầu pages_show_list, pages_read_engagement và pages_manage_posts để tải video, đăng bài lên Page. Muốn tự đăng bình luận cần thêm pages_manage_engagement. Khi App ở Development mode, người thử cần được thêm làm người thử nghiệm hoặc quản trị viên ứng dụng." badge="META APP REVIEW" />
        <SetupStep number="03" title="Admin đăng nhập và chọn Page" detail="Sau OAuth, tool hiển thị danh sách Page được cấp quyền. Chọn Page cụ thể; gỡ khỏi tool sẽ hủy lịch chưa đăng và xóa token cục bộ nhưng không xóa Page Facebook." badge="ĐÃ TRIỂN KHAI" />
        <SetupStep number="04" title="Thiết lập Muse và tạo video" detail="Chỉ có thể tự động tạo video nếu Muse cung cấp API/luồng tích hợp được hỗ trợ. Nếu không có API, dùng tải MP4 từ Muse lên tool thay vì giả lập đăng nhập." badge="CẦN XÁC MINH" />
        <SetupStep number="05" title="Chạy scheduler trên máy chủ 24/7" detail="Worker đã được tích hợp và tự đăng khi API đang chạy. Để không bỏ lỡ lịch, cần máy chủ 24/7, database bền vững và nơi lưu video phù hợp." badge="CẦN TRIỂN KHAI" />
        <div className="setup-disclaimer"><ShieldCheck size={17} /><p>Đăng nhập, link mời admin, cấu hình Page và lịch lưu trong SQLite cục bộ. OAuth Meta đã được tích hợp vào mã nhưng cần App ID, App Secret, encryption key và App Review trước khi dùng thật.</p></div>
      </div>
    </>
  )
}

function SetupStep({ number, title, detail, badge }: { number: string; title: string; detail: string; badge: string }) {
  return <article className="setup-step"><span className="step-number">{number}</span><div className="step-copy"><h3>{title}</h3><p>{detail}</p></div><span className="step-badge">{badge}</span></article>
}

function EmptyState({ icon, title, detail, action, onClick }: { icon: ReactNode; title: string; detail: string; action: string; onClick: () => void }) {
  return <div className="empty-state"><div className="empty-icon">{icon}</div><strong>{title}</strong><p>{detail}</p><button className="button button-outline" onClick={onClick}><Plus size={15} />{action}</button></div>
}

function StatusBadge({ status }: { status: PostStatus }) {
  const labels: Record<PostStatus, string> = { Draft: 'Nháp', Scheduled: 'Chờ đăng', Publishing: 'Đang đăng', Published: 'Đã đăng', Failed: 'Lỗi đăng', Cancelled: 'Đã hủy' }
  return <span className={`status-badge ${status.toLowerCase()}`}><i />{labels[status]}</span>
}

function PageModal({ initialPage, onClose, onSave }: { initialPage: Channel | null; onClose: () => void; onSave: (channel: Pick<Channel, 'name' | 'team' | 'voice'>) => void }) {
  const [name, setName] = useState(initialPage?.name ?? '')
  const [team, setTeam] = useState(initialPage?.team ?? '')
  const [voice, setVoice] = useState(initialPage?.voice?.trim() || 'Năng lượng, cuồng nhiệt')
  const saveLabel = initialPage ? 'Lưu cấu hình' : 'Thêm cấu hình'
  return <Modal title={initialPage ? 'Cấu hình Page & đội bóng' : 'Thêm cấu hình Page'} subtitle="Thiết lập đội bóng và phong cách nội dung riêng cho Page." onClose={onClose} onSave={() => name.trim() && onSave({ name: name.trim(), team: team.trim(), voice })} saveLabel={saveLabel}>
    <label className="field-label">Tên Page<input autoFocus placeholder="Ví dụ: Eagles Nation Vietnam" value={name} onChange={(event) => setName(event.target.value)} /></label>
    <label className="field-label">Đội bóng / chủ đề<input placeholder="Ví dụ: Philadelphia Eagles" value={team} onChange={(event) => setTeam(event.target.value)} /></label>
    <label className="field-label">Phong cách nội dung<select value={voice} onChange={(event) => setVoice(event.target.value)}><option>Năng lượng, cuồng nhiệt</option><option>Phân tích chiến thuật</option><option>Hài hước, gần gũi</option><option>Tin tức, khách quan</option></select></label>
    <div className="inline-warning"><ShieldCheck size={15} />Cấu hình được lưu trong workspace. Dùng nút kết nối riêng để cấp quyền Facebook cho Page.</div>
  </Modal>
}

function PostModal({ channels, onClose, onSave }: { channels: Channel[]; onClose: () => void; onSave: (post: NewPost, onProgress: (percentage: number) => void) => Promise<boolean> }) {
  const [pageId, setPageId] = useState(channels[0]?.id ?? '')
  const [title, setTitle] = useState('')
  const [caption, setCaption] = useState('')
  const [videoFile, setVideoFile] = useState<File | null>(null)
  const [videoError, setVideoError] = useState('')
  const [comment, setComment] = useState('')
  const [scheduledAt, setScheduledAt] = useState(getLocalDateTime())
  const [status, setStatus] = useState<PostStatus>('Scheduled')
  const [isSaving, setIsSaving] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  const selectedChannel = channels.find((channel) => channel.id === pageId)
  const closeModal = () => { if (!isSaving) onClose() }
  async function savePost() {
    if (!pageId || !title.trim() || videoError || isSaving) return
    setIsSaving(true)
    try {
      await onSave({
        pageId,
        title: title.trim(),
        caption,
        videoName: videoFile?.name ?? '',
        videoFile,
        comment,
        scheduledAt,
        status,
      }, setUploadProgress)
    } finally {
      setIsSaving(false)
      setUploadProgress(0)
    }
  }
  return <Modal title="Lên lịch nội dung" subtitle="Chuẩn bị video và bình luận cho một Page." onClose={closeModal} onSave={() => { void savePost() }} saveDisabled={isSaving || !title.trim() || Boolean(videoError)} saveLabel={isSaving ? videoFile ? `Đang tải video ${uploadProgress}%` : 'Đang lưu...' : status === 'Draft' ? 'Lưu nháp' : 'Thêm vào lịch'}>
    {channels.length === 0 ? <div className="inline-warning"><Users size={15} />Thêm cấu hình Page trước khi tạo lịch đăng.<button className="link-button" onClick={onClose}>Đóng</button></div> : <>
      <label className="field-label">Đăng lên Page<select value={pageId} onChange={(event) => setPageId(event.target.value)}>{channels.map((channel) => <option key={channel.id} value={channel.id}>{channel.name} · {channel.team}</option>)}</select></label>
      {selectedChannel && <div className="team-hint"><Sparkles size={14} />Đội: {selectedChannel.team || 'chưa cấu hình'} · Giọng: {selectedChannel.voice}</div>}
      <label className="field-label">Tiêu đề<input autoFocus placeholder="Ví dụ: Nhìn lại trận đấu tuần này" value={title} onChange={(event) => setTitle(event.target.value)} /></label>
      <label className="field-label">Caption<textarea placeholder="Nội dung bài đăng..." rows={3} value={caption} onChange={(event) => setCaption(event.target.value)} /></label>
      <label className="field-label">Video MP4 · tối đa 5.000 MB<input type="file" accept=".mp4,video/mp4" onChange={(event) => {
        const file = event.target.files?.[0] ?? null
        setVideoError('')
        if (file && (file.size > maxVideoSizeBytes || !file.name.toLowerCase().endsWith('.mp4'))) {
          setVideoFile(null)
          setVideoError(file.size > maxVideoSizeBytes ? 'Video vượt quá giới hạn 5.000 MB.' : 'Chỉ chấp nhận tệp có đuôi .mp4.')
          event.target.value = ''
          return
        }
        setVideoFile(file)
      }} /></label>
      {videoFile && <div className="inline-warning"><FileVideo2 size={15} />{videoFile.name} · {(videoFile.size / 1_000_000).toFixed(1)} MB</div>}
      {videoError && <div className="upload-error" role="alert">{videoError}</div>}
      {isSaving && videoFile && <div className="upload-progress" role="status"><div><span style={{ width: `${uploadProgress}%` }} /></div><span>Đang tải lên: {uploadProgress}%</span></div>}
      <label className="field-label">Bình luận sau khi đăng<textarea placeholder="Nhập bình luận sẽ đăng sau khi video đăng thành công..." rows={2} value={comment} onChange={(event) => setComment(event.target.value)} /></label>
      <div className="form-two"><label className="field-label">Ngày và giờ<input type="datetime-local" value={scheduledAt} onChange={(event) => setScheduledAt(event.target.value)} /></label><label className="field-label">Trạng thái<select value={status} onChange={(event) => setStatus(event.target.value as PostStatus)}><option value="Scheduled">Chờ đăng</option><option value="Draft">Lưu nháp</option></select></label></div>
      <div className="inline-warning"><Clock3 size={15} />Video được lưu trên máy chủ cục bộ. Tự động đăng chưa được bật.</div>
    </>}
  </Modal>
}

function Modal({ title, subtitle, children, onClose, onSave, saveLabel, saveDisabled }: { title: string; subtitle: string; children: ReactNode; onClose: () => void; onSave: () => void; saveLabel: string; saveDisabled?: boolean }) {
  return <div className="modal-backdrop" onMouseDown={onClose}><section className="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" onMouseDown={(event) => event.stopPropagation()}><div className="modal-heading"><div><h2 id="modal-title">{title}</h2><p>{subtitle}</p></div><button className="icon-action" onClick={onClose} aria-label="Đóng"><X size={18} /></button></div><div className="modal-body">{children}</div><div className="modal-footer"><button className="button button-quiet" onClick={onClose}>Hủy</button><button className="button button-primary" onClick={onSave} disabled={saveDisabled}>{saveLabel}</button></div></section></div>
}

export default App
