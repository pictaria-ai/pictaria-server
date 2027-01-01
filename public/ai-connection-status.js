// Format deadlines in the browser's timezone, not the server's timezone.
function aiConnectionMessage(status) {
  const deadline = Number.isFinite(status?.retryAt) ? new Date(status.retryAt) : null;
  if (!deadline || !Number.isFinite(deadline.getTime())) return status?.message ?? '';
  // Show seconds for short waits, including a cooldown ending in this minute.
  const timeStyle = deadline.getTime() - Date.now() <= 5 * 60_000 ? 'medium' : 'short';
  const when = deadline.toLocaleString(undefined, { dateStyle: 'medium', timeStyle });
  if (status.state === 'cooldown') {
    return `AI connection is cooling down until ${when}. Eligible work can try again afterward.`;
  }
  // A pause with a wait that is still running: verifying has to wait too.
  if (status.state === 'paused') {
    return status.reason === 'auth'
      ? `${status.message} You can verify this key after ${when}. A different key can be verified right away.`
      : `${status.message} AI connection is cooling down until ${when}.`;
  }
  return status?.message ?? '';
}
