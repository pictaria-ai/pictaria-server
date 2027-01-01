// Format deadlines in the browser's timezone, not the server's timezone.
function aiConnectionMessage(status) {
  const deadline = Number.isFinite(status?.retryAt) ? new Date(status.retryAt) : null;
  if (status?.state === 'cooldown' && deadline && Number.isFinite(deadline.getTime())) {
    const when = deadline.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    return `AI connection is cooling down until ${when}. Eligible work can try again afterward.`;
  }
  // A pause with a wait that is still running: verifying has to wait too.
  if (status?.state === 'paused' && deadline && Number.isFinite(deadline.getTime())) {
    const when = deadline.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    return status.reason === 'auth'
      ? `${status.message} You can verify this key after ${when}. A different key can be verified right away.`
      : `${status.message} AI connection is cooling down until ${when}.`;
  }
  return status?.message ?? '';
}
