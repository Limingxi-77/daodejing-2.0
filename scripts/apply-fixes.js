// One-shot script: re-apply high-priority fixes + medium-priority optimizations
// Run: node scripts/apply-fixes.js

const fs = require('fs')
const path = require('path')

const srcPath = path.join(__dirname, '..', 'backend', 'app.js')
let src = fs.readFileSync(srcPath, 'utf-8').replace(/\r\n/g, '\n')
const origLen = src.length

// ─── Helper: exact-match replace (once) ───────────────────────────
function replaceOnce(oldText, newText) {
  const idx = src.indexOf(oldText)
  if (idx === -1) {
    console.error(`NOT FOUND: ${oldText.slice(0, 80)}...`)
    return false
  }
  src = src.slice(0, idx) + newText + src.slice(idx + oldText.length)
  return true
}

// ================================================================
// 1. TTS async write  (high-priority re-apply)
// ================================================================
replaceOnce(
  `    if (!fsSync.existsSync(uploadDir)) fsSync.mkdirSync(uploadDir, { recursive: true })
    const filePath = path.join(uploadDir, fileName)
    fsSync.writeFileSync(filePath, audioBuffer)`,
  `    await fs.mkdir(uploadDir, { recursive: true })
    const filePath = path.join(uploadDir, fileName)
    await fs.writeFile(filePath, audioBuffer)`
)
console.log('[1/7] TTS async write ✓')

// ================================================================
// 2. Session search: DB-level filtering (high-priority re-apply)
// ================================================================
replaceOnce(
  `    const keyword = String(req.query.q || '').trim().toLowerCase()
    const persona = String(req.query.persona || '').trim()
    const [rows] = await pool.execute(
      'SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC',
      [req.user.id]
    )

    const results = rows
      .map(formatConversation)
      .filter(conversation => {
        const matchesPersona = !persona || conversation.persona === persona
        const matchesKeyword = !keyword ||
          conversation.title.toLowerCase().includes(keyword) ||
          conversation.messages.some(message => String(message.content || '').toLowerCase().includes(keyword))
        return matchesPersona && matchesKeyword
      })`,
  `    const keyword = String(req.query.q || '').trim().toLowerCase()
    const persona = String(req.query.persona || '').trim()

    const conditions = ['user_id = ?']
    const params = [req.user.id]
    if (persona) {
      conditions.push('messages LIKE ?')
      params.push('%"persona":"' + persona + '"%')
    }
    if (keyword) {
      conditions.push('title LIKE ?')
      params.push('%' + keyword + '%')
    }
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''
    const [rows] = await pool.execute(
      'SELECT * FROM conversations ' + where + ' ORDER BY updated_at DESC',
      params
    )

    const results = rows.map(formatConversation).filter(conversation => {
      if (!keyword) return true
      // title already filtered in SQL; only check message content in-memory
      return conversation.messages.some(message =>
        String(message.content || '').toLowerCase().includes(keyword)
      )
    })`
)
console.log('[2/7] Session search DB-level filtering ✓')

// ================================================================
// 3. AI stream timeout (high-priority re-apply)
// ================================================================
const AI_STREAM_IDLE_MS = process.env.AI_STREAM_IDLE_TIMEOUT_MS || 45000
const AI_STREAM_MAX_MS  = process.env.AI_STREAM_MAX_TIMEOUT_MS  || 300000

replaceOnce(
  `  let streamClosed = false

  const closeStream = () => {
    if (streamClosed) return
    streamClosed = true
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    if (mockTimer) clearTimeout(mockTimer)
    upstreamAbort.abort()
    try { res.end() } catch { /* socket already closed */ }
  }`,
  `  let streamClosed = false
  let idleTimer = null
  let maxTimer = null

  const clearTimers = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
    if (maxTimer)  { clearTimeout(maxTimer);  maxTimer  = null }
  }

  const closeStream = () => {
    if (streamClosed) return
    streamClosed = true
    clearTimers()
    if (heartbeatTimer) clearInterval(heartbeatTimer)
    if (mockTimer) clearTimeout(mockTimer)
    upstreamAbort.abort()
    try { res.end() } catch { /* socket already closed */ }
  }

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      if (!streamClosed) {
        console.error(JSON.stringify({ level: 'warn', action: 'ai_stream_idle_timeout', requestId: req.requestId, userId: req.user?.id }))
        closeStream()
      }
    }, ${AI_STREAM_IDLE_MS})
  }

  maxTimer = setTimeout(() => {
    if (!streamClosed) {
      console.error(JSON.stringify({ level: 'warn', action: 'ai_stream_max_timeout', requestId: req.requestId, userId: req.user?.id }))
      closeStream()
    }
  }, ${AI_STREAM_MAX_MS})`
)
console.log('[3/7] AI stream timeout ✓')

// ================================================================
// 4. Community posts: LEFT JOIN (front-end query) — medium priority
// ================================================================
replaceOnce(
  `    const [rows] = await pool.query(
      \`SELECT p.*, u.username, u.display_name,
        (SELECT COUNT(*) FROM community_likes l WHERE l.post_id = p.id) AS like_count,
        (SELECT COUNT(*) FROM community_comments c WHERE c.post_id = p.id AND c.status = 'published') AS comment_count,
        (SELECT COUNT(*) FROM community_bookmarks b WHERE b.post_id = p.id) AS bookmark_count,
        EXISTS(SELECT 1 FROM community_likes l WHERE l.post_id = p.id AND l.user_id = ?) AS liked,
        EXISTS(SELECT 1 FROM community_bookmarks b WHERE b.post_id = p.id AND b.user_id = ?) AS bookmarked
       FROM community_posts p
       LEFT JOIN users u ON u.id = p.user_id
       \${where}
       ORDER BY p.is_pinned DESC, p.created_at DESC
       LIMIT ? OFFSET ?\`,
      [req.user.id, req.user.id, ...params, Number(pageSize), Number(offset)]
    )`,
  `    const [rows] = await pool.query(
      \`SELECT p.*, u.username, u.display_name,
        COALESCE(agg_l.like_count, 0) AS like_count,
        COALESCE(agg_c.comment_count, 0) AS comment_count,
        COALESCE(agg_b.bookmark_count, 0) AS bookmark_count,
        (ul.post_id IS NOT NULL) AS liked,
        (ub.post_id IS NOT NULL) AS bookmarked
       FROM community_posts p
       LEFT JOIN users u ON u.id = p.user_id
       LEFT JOIN (SELECT post_id, COUNT(*) AS like_count FROM community_likes GROUP BY post_id) agg_l ON agg_l.post_id = p.id
       LEFT JOIN (SELECT post_id, COUNT(*) AS comment_count FROM community_comments WHERE status = 'published' GROUP BY post_id) agg_c ON agg_c.post_id = p.id
       LEFT JOIN (SELECT post_id, COUNT(*) AS bookmark_count FROM community_bookmarks GROUP BY post_id) agg_b ON agg_b.post_id = p.id
       LEFT JOIN community_likes ul ON ul.post_id = p.id AND ul.user_id = ?
       LEFT JOIN community_bookmarks ub ON ub.post_id = p.id AND ub.user_id = ?
       \${where}
       ORDER BY p.is_pinned DESC, p.created_at DESC
       LIMIT ? OFFSET ?\`,
      [req.user.id, req.user.id, ...params, Number(pageSize), Number(offset)]
    )`
)
console.log('[4/7] Community posts LEFT JOIN (front-end) ✓')

// ================================================================
// 5. Community posts: LEFT JOIN (admin query) — medium priority
// ================================================================
replaceOnce(
  `    const [rows] = await pool.query(
      \`SELECT p.*, u.username, u.display_name,
        (SELECT COUNT(*) FROM community_likes l WHERE l.post_id = p.id) AS like_count,
        (SELECT COUNT(*) FROM community_comments c WHERE c.post_id = p.id) AS comment_count,
        (SELECT COUNT(*) FROM community_bookmarks b WHERE b.post_id = p.id) AS bookmark_count
       FROM community_posts p
       LEFT JOIN users u ON u.id = p.user_id
       \${where}
       ORDER BY p.created_at DESC
       LIMIT ? OFFSET ?\`,
      [...params, Number(pageSize), Number(offset)]
    )`,
  `    const [rows] = await pool.query(
      \`SELECT p.*, u.username, u.display_name,
        COALESCE(agg_l.like_count, 0) AS like_count,
        COALESCE(agg_c.comment_count, 0) AS comment_count,
        COALESCE(agg_b.bookmark_count, 0) AS bookmark_count
       FROM community_posts p
       LEFT JOIN users u ON u.id = p.user_id
       LEFT JOIN (SELECT post_id, COUNT(*) AS like_count FROM community_likes GROUP BY post_id) agg_l ON agg_l.post_id = p.id
       LEFT JOIN (SELECT post_id, COUNT(*) AS comment_count FROM community_comments GROUP BY post_id) agg_c ON agg_c.post_id = p.id
       LEFT JOIN (SELECT post_id, COUNT(*) AS bookmark_count FROM community_bookmarks GROUP BY post_id) agg_b ON agg_b.post_id = p.id
       \${where}
       ORDER BY p.created_at DESC
       LIMIT ? OFFSET ?\`,
      [...params, Number(pageSize), Number(offset)]
    )`
)
console.log('[5/7] Community posts LEFT JOIN (admin) ✓')

// ================================================================
// 6. Error logging: add logRouteError + replace console.error calls
// ================================================================

// 6a. Insert logRouteError helper after logServiceCall
const logHelper = `

function logRouteError({ req, error, action, extra = {} }) {
  const payload = {
    level: 'error',
    requestId: req.requestId || null,
    userId: req.user?.id || null,
    action,
    error: error?.message || String(error),
    stack: error?.stack ? error.stack.split('\\n').slice(0, 4).join(' | ') : null,
    extra,
    timestamp: new Date().toISOString()
  }
  console.error(JSON.stringify(payload))
}
`

replaceOnce(
  `}

const AI_PROVIDERS = {`,
  `}${logHelper}
const AI_PROVIDERS = {`
)
console.log('[6a/7] logRouteError helper added ✓')

// 6b. Replace bare console.error in catch blocks
const errorReplacements = [
  [`console.error('AI 代理调用失败:', error)`,
   `logRouteError({ req, error, action: 'AI 代理调用失败' })`],
  [`console.error('AI 流式代理调用失败:', error)`,
   `logRouteError({ req, error, action: 'AI 流式代理调用失败' })`],
  [`console.error('AI 议事调用失败:', error)`,
   `logRouteError({ req, error, action: 'AI 议事调用失败' })`],
  [`console.error('MiMo TTS 调用失败:', error)`,
   `logRouteError({ req, error, action: 'TTS 调用失败', extra: { provider: 'mimo' } })`],
  [`console.error('AI 画作生成失败:', error)`,
   `logRouteError({ req, error, action: 'AI 画作生成失败', extra: { provider: 'dashscope' } })`],
  [`console.error('注册失败:', error)`,
   `logRouteError({ req, error, action: '注册失败' })`],
  [`console.error('登录失败:', error)`,
   `logRouteError({ req, error, action: '登录失败' })`],
  [`console.error('获取社区帖子失败:', error)`,
   `logRouteError({ req, error, action: '获取社区帖子失败' })`],
  [`console.error('后台获取社区帖子失败:', error)`,
   `logRouteError({ req, error, action: '后台获取社区帖子失败' })`],
]

for (const [old, rep] of errorReplacements) {
  if (!replaceOnce(old, rep)) {
    console.error(`  ERROR replacing: ${old.slice(0, 60)}`)
  }
}
console.log('[6b/7] catch block console.error → logRouteError ✓')

// ================================================================
// 7. Global error middleware (before app.listen)
// ================================================================
replaceOnce(
  `const PORT = process.env.PORT || 8000`,
  `// ── Global error handler ─────────────────────────────────────
app.use((err, req, res, _next) => {
  logRouteError({ req, error: err, action: 'unhandled_route_error', extra: { url: req.originalUrl, method: req.method } })
  if (!res.headersSent) {
    res.status(500).json({ success: false, message: '服务器内部错误' })
  }
})

const PORT = process.env.PORT || 8000`
)
console.log('[7/7] Global error middleware ✓')

// ─── Write back ──────────────────────────────────────────────
fs.writeFileSync(srcPath, src.replace(/\n/g, '\r\n'), 'utf-8')
console.log(`\nDone. ${origLen} → ${src.length} bytes`)
