// One place to answer a request that failed with an exception.
//
// Why: route handlers used to reply `500 { error: err.message }`, which can hand
// the browser internal text (SQL errors, file paths). Now:
//   - an error thrown on purpose with a 4xx `status` (e.g. "not found") keeps
//     its friendly message, because the user needs to see it;
//   - anything else is a real crash: the details go to the server log (so they
//     still show up in `docker compose logs plated`) and the browser only gets a
//     plain "Server error".
function sendError(res, err) {
  const status = err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500
    ? err.status
    : 500;
  if (status === 500) {
    console.error(`[${res.req ? res.req.method + ' ' + res.req.originalUrl : 'request'}]`, err);
    return res.status(500).json({ error: 'Server error' });
  }
  return res.status(status).json({ error: err.message });
}

module.exports = { sendError };
