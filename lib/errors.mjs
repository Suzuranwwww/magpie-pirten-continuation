/** Shared session-limit detection and error classification for relay and monitor snapshot.
 * Only inspects structured error fields (error.message/code/type, message, detail)
 * or short non-JSON text — never arbitrary echoed request/prompt fields.
 */

const MAX_RAW_TEXT = 2048
const SAFE_CODE_RE = /^[a-z0-9_.-]{1,64}$/i

// Strip quoted substrings so parameter-validation errors quoting user input do not false-positive.
const QUOTED_SEGMENT_RE = /"[^"\n]{0,300}"|'[^'\n]{0,300}'|「[^」\n]{0,300}」|“[^”\n]{0,300}”|‘[^’\n]{0,300}’/g

const CODE_LIMIT_RE = /(?:^(?:session|conversation|thread|dialog)[_-](?:(?:call|turn|round|msg|message|request)[_-])?limit(?:[_-](?:reached|exceeded))?$)|(?:^(?:max|too[_-]many)[_-](?:turns?|calls?|rounds?)(?:[_-]per[_-](?:session|conversation))?$)/i

const ZH_NUMERIC_LIMIT_RE = /(?:本|当前|该|此)?会话[^。！？\n]{0,20}?(?:已?达(?:到)?|超过|超出|已满|触发|上限为?)\s*(\d+)\s*(次|轮|回合|条|步)?\s*(?:上限|限制|额度)/
const ZH_NUMERIC_LIMIT_ALT_RE = /(?:累计|总计|单会话)[^。！？\n]{0,16}?(?:调用|对话|请求|轮次|轮数|回合)[^。！？\n]{0,10}?(?:已?达(?:到)?|超过|超出|已满|触发)\s*(\d+)\s*(次|轮|回合|条|步)?\s*(?:上限|限制|额度)/
const ZH_REVERSED_LIMIT_RE = /(?:本|当前|该|此)?会话[^。！？\n]{0,20}?(?:上限|限制|额度)\s*(?:为|是|:|：)\s*(\d+)\s*(次|轮|回合|条|步)/
const ZH_NEW_SESSION_LIMIT_RE = /(?:已?达(?:到)?|超过|超出|触发|已满)[^。！？\n]{0,16}?(?:上限|限制|额度)[^。！？\n]{0,24}?请(?:重新)?(?:新开|新建|开启新|切换新|另开)(?:一个)?会话/
const ZH_NEW_SESSION_LIMIT_ALT_RE = /请(?:重新)?(?:新开|新建|开启新|切换新|另开)(?:一个)?会话[^。！？\n]{0,24}?(?:上限|限制|额度|满\s*\d+)/
const EN_SESSION_LIMIT_NUM_RE = /\b(?:this|current)?\s*(?:session|conversation|thread)\b[^.\n]{0,40}\b(?:reached|exceeded|hit)\b[^.\n]{0,20}?\b(\d+)\s*(calls?|turns?|rounds?|requests?|messages?)\s*(?:limit|cap|maximum)\b/i
const EN_SESSION_LIMIT_RE = /\b(?:this|current)?\s*(?:session|conversation|thread)\b[^.\n]{0,40}\b(?:reached|exceeded|hit)\b[^.\n]{0,30}\b(calls?|turns?|rounds?|requests?|messages?)?\s*(?:limit|cap|maximum)\b/i
const EN_NEW_SESSION_LIMIT_RE = /\b(?:limit|cap|maximum)\b[^.\n]{0,30}\b(?:start|open)\s+(?:a\s+)?new\s+(?:session|conversation|thread)\b/i

const IMAGE_BLOCKED_RE = /本站只收文本/
const ZH_CONTEXT_LIMIT_RE = /上下文[^。！？\n]{0,16}?(?:已?接近|已?达(?:到)?|超过|超出|已满|过长)[^。！？\n]{0,16}?(?:上限|限制|窗口)/
const EN_CONTEXT_LIMIT_RE = /\bcontext\b[^.\n]{0,24}\b(?:length|window|size|limit|tokens?)\b[^.\n]{0,24}\b(?:exceed(?:ed)?|reached|near|full|maximum|too\s+long)\b|\bmaximum\s+context\s+length\b/i
const CODE_CONTEXT_LIMIT_RE = /(?:^context[_-](?:length|window|limit)(?:[_-](?:exceeded|reached))?$)/i
const ZH_COMPACTION_UNSUPPORTED_RE = /不支持[^。！？\n]{0,10}?上下文压缩/
const EN_COMPACTION_UNSUPPORTED_RE = /\bcompaction\b[^.\n]{0,24}\bnot\s+supported\b|\bunsupported\b[^.\n]{0,16}\bcompaction\b/i

const NO_MATCH = Object.freeze({ matched: false, kind: null, limit: null, signal: null, errorCode: '' })

function isObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value) && !(value instanceof Uint8Array))
}

function sanitizeCode(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  return SAFE_CODE_RE.test(trimmed) ? trimmed : ''
}

export function extractErrorFields(input) {
  if (input === null || input === undefined) return { message: '', code: '', type: '' }
  if (isObject(input)) {
    const errObj = isObject(input.error) ? input.error : null
    const message = errObj && typeof errObj.message === 'string'
      ? errObj.message
      : typeof input.error === 'string'
        ? input.error
        : typeof input.message === 'string'
          ? input.message
          : typeof input.detail === 'string'
            ? input.detail
            : ''
    const code = sanitizeCode(errObj?.code ?? input.code)
    const type = sanitizeCode(errObj?.type ?? input.type)
    return { message, code, type }
  }
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input)
  const trimmed = text.trim()
  if (!trimmed) return { message: '', code: '', type: '' }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (isObject(parsed)) return extractErrorFields(parsed)
    } catch {
      // Fall back to bounded plain text below when the body is not valid JSON.
    }
  }
  return { message: trimmed.slice(0, MAX_RAW_TEXT), code: '', type: '' }
}

function kindFromUnit(unit) {
  const u = String(unit || '').toLowerCase()
  if (u === '轮' || u === '回合' || u === 'turn' || u === 'turns' || u === 'round' || u === 'rounds') return 'turn_limit'
  if (u === '次' || u === 'call' || u === 'calls' || u === 'request' || u === 'requests') return 'call_limit'
  return 'session_limit'
}

export function detectSessionLimit(input) {
  const { message, code, type } = extractErrorFields(input)
  const errorCode = code || type

  if ((code && CODE_LIMIT_RE.test(code)) || (type && CODE_LIMIT_RE.test(type))) {
    const joined = `${code} ${type}`.toLowerCase()
    const kind = /turn|round/.test(joined) ? 'turn_limit' : /call|request/.test(joined) ? 'call_limit' : 'session_limit'
    return { matched: true, kind, limit: null, signal: 'code', errorCode }
  }

  if (!message) return { ...NO_MATCH, errorCode }
  const cleaned = message.replace(QUOTED_SEGMENT_RE, ' ')

  for (const re of [ZH_NUMERIC_LIMIT_RE, ZH_NUMERIC_LIMIT_ALT_RE, ZH_REVERSED_LIMIT_RE]) {
    const m = re.exec(cleaned)
    if (m) {
      const parsedNum = Number(m[1])
      return {
        matched: true,
        kind: kindFromUnit(m[2]),
        limit: Number.isSafeInteger(parsedNum) ? parsedNum : null,
        signal: 'zh_numeric',
        errorCode,
      }
    }
  }

  if (ZH_NEW_SESSION_LIMIT_RE.test(cleaned) || ZH_NEW_SESSION_LIMIT_ALT_RE.test(cleaned)) {
    return { matched: true, kind: 'session_limit', limit: null, signal: 'zh_new_session', errorCode }
  }

  const enNumMatch = EN_SESSION_LIMIT_NUM_RE.exec(cleaned)
  if (enNumMatch) {
    const parsedNum = Number(enNumMatch[1])
    return {
      matched: true,
      kind: kindFromUnit(enNumMatch[2]),
      limit: Number.isSafeInteger(parsedNum) ? parsedNum : null,
      signal: 'en_limit',
      errorCode,
    }
  }

  const enMatch = EN_SESSION_LIMIT_RE.exec(cleaned)
  if (enMatch) {
    return {
      matched: true,
      kind: kindFromUnit(enMatch[1]),
      limit: null,
      signal: 'en_limit',
      errorCode,
    }
  }

  if (EN_NEW_SESSION_LIMIT_RE.test(cleaned)) {
    return { matched: true, kind: 'session_limit', limit: null, signal: 'en_limit', errorCode }
  }

  return { ...NO_MATCH, errorCode }
}

export function detectContextLimit(input) {
  const { message, code, type } = extractErrorFields(input)
  if ((code && CODE_CONTEXT_LIMIT_RE.test(code)) || (type && CODE_CONTEXT_LIMIT_RE.test(type))) return true
  if (!message) return false
  const cleaned = message.replace(QUOTED_SEGMENT_RE, ' ')
  return ZH_CONTEXT_LIMIT_RE.test(cleaned) || EN_CONTEXT_LIMIT_RE.test(cleaned)
}

export function detectCompactionUnsupported(input) {
  const { message } = extractErrorFields(input)
  if (!message) return false
  const cleaned = message.replace(QUOTED_SEGMENT_RE, ' ')
  return ZH_COMPACTION_UNSUPPORTED_RE.test(cleaned) || EN_COMPACTION_UNSUPPORTED_RE.test(cleaned)
}

export function classifyPirtenError(status, input) {
  const code = Number(status) || 0
  if (code >= 200 && code < 300) return 'ok'
  if (code === 499) return 'cancelled'
  if (code === 403) return 'no_subscription'
  if (code === 400) {
    const { message } = extractErrorFields(input)
    if (detectSessionLimit(input).matched) return 'session_100'
    if (detectContextLimit(input)) return 'context_limit'
    if (detectCompactionUnsupported(input)) return 'compaction_unsupported'
    if (IMAGE_BLOCKED_RE.test(message)) return 'image_blocked'
    return 'other_err'
  }
  if (code >= 400) return 'other_err'
  return 'unknown'
}
