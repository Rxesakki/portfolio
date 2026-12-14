// First run and File > Server settings: asks for the server address, checks it answers, saves it.
const form = document.getElementById('form');
const input = document.getElementById('server');
const button = document.getElementById('go');
const error = document.getElementById('error');
window.nexticketDesktop.info().then((i) => { if (i.serverUrl) input.value = i.serverUrl; });
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  button.disabled = true;
  button.textContent = 'Connecting…';
  error.textContent = '';
  const res = await window.nexticketDesktop.saveServer(input.value);
  if (!res.ok) {
    error.textContent = res.error || 'Could not connect';
    button.disabled = false;
    button.textContent = 'Connect';
  }
});
