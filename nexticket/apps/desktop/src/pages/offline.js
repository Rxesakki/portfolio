// Shown while the server can't be reached; the app also retries by itself every 15 seconds.
const server = new URLSearchParams(location.search).get('server') || '';
document.getElementById('server').textContent = server ? `${server} isn't answering. Trying again automatically.` : '';
document.getElementById('retry').addEventListener('click', () => window.nexticketDesktop.retry());
