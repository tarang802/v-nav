/**
 * Turns an API error into a sentence a student can act on. Field-level
 * validation details are returned separately by `fieldErrors`.
 */
const MESSAGES = {
  NETWORK_ERROR: 'Cannot reach the server. Check your connection and try again.',
  INVALID_CREDENTIALS: 'That email or password is not right.',
  EMAIL_NOT_VERIFIED: 'Verify your email before signing in.',
  ACCOUNT_SUSPENDED: 'This account is suspended.',
  EMAIL_DOMAIN_NOT_ALLOWED: 'Use your @vitstudent.ac.in email address.',
  EMAIL_TAKEN: 'An account with this email already exists. Sign in instead.',
  REG_NO_TAKEN: 'This registration number already belongs to a verified account.',
  WEAK_PASSWORD: 'Choose a stronger password: at least 10 characters, not a common one, and not your name or email.',
  INVALID_CODE: 'That code is wrong or has expired. Request a new one.',
  INVALID_TOKEN: 'This reset link is invalid or has expired. Request a new one.',
  ALREADY_FRIENDS: 'You are already friends.',
  FRIEND_REQUEST_EXISTS: 'There is already a pending request between you.',
  FRIEND_LIMIT_REACHED: 'A friend or request limit has been reached.',
  FRIEND_REQUESTS_DISABLED: 'This student is not accepting friend requests.',
  OFF_CAMPUS: 'Pick a place on campus.',
  INVALID_TIME_RANGE: 'Check the times: the event must end after it starts, last at most 14 days, and not be over already.',
  PAYLOAD_TOO_LARGE: 'That file is too large. Images can be at most 5 MB.',
  UNSUPPORTED_MEDIA_TYPE: 'Use a JPEG, PNG or WebP image.',
  FORBIDDEN: 'You are not allowed to do that.',
  NOT_FOUND: 'Not found. It may have been removed, or you may not have access.',
  SERVICE_UNAVAILABLE: 'The service is busy. Try again in a moment.',
}

export function errorMessage(err) {
  if (!err) return null
  if (err.code === 'RATE_LIMITED' || err.code === 'ACCOUNT_LOCKED') {
    const minutes = err.retryAfter ? Math.ceil(err.retryAfter / 60) : null
    const what = err.code === 'ACCOUNT_LOCKED' ? 'Too many failed attempts.' : 'Too many requests.'
    return minutes ? `${what} Try again in about ${minutes} min.` : `${what} Try again later.`
  }
  if (err.code === 'VALIDATION_ERROR') return 'Check the highlighted fields.'
  return MESSAGES[err.code] ?? err.message ?? 'Something went wrong. Try again.'
}

/** `{ title: 'Too short' }` from VALIDATION_ERROR details such as `body.title`. */
export function fieldErrors(err) {
  if (err?.code !== 'VALIDATION_ERROR' || !Array.isArray(err.details)) return {}
  const out = {}
  for (const d of err.details) {
    const key = String(d.path ?? '').replace(/^(body|query|params)\.?/, '').split('.')[0]
    if (key && !out[key]) out[key] = d.message
  }
  return out
}
