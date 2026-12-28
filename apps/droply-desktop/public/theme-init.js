// Dijalankan sebelum render supaya tema tidak berkedip saat halaman dibuka.
(function () {
  var saved = null;
  try { saved = localStorage.getItem('droply_theme'); } catch (e) { /* penyimpanan diblokir */ }
  var dark = saved ? saved === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.classList.toggle('dark', dark);
})();
