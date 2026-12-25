'use strict';
const $ = id => document.getElementById(id);
const video = $('video');
// Alle Daten kommen über das Programm. Es setzt dieselben Kopfzeilen wie die ursprüngliche Seite.
const route = url => '/p?u=' + encodeURIComponent(url);
let source, dispose = () => {}, recoveries = 0;

function fail(text) { $('text').textContent = text; $('error').hidden = false; $('tools').hidden = true; }
function options(select, entries, chosen, onchange) {
  select.replaceChildren(...entries.map(([value, label]) => new Option(label, value, false, String(value) === String(chosen))));
  select.onchange = () => onchange(Number(select.value));
}
function menus(quality, audio) {
  $('qualityBox').hidden = quality.entries.length < 2; $('audioBox').hidden = audio.entries.length < 2;
  options($('quality'), [[-1, 'Automatisch'], ...quality.entries], -1, quality.set);
  options($('audio'), audio.entries, audio.chosen, audio.set);
  $('tools').hidden = false;
}

class RoutedLoader extends Hls.DefaultConfig.loader {
  load(context, config, callbacks) {
    const original = context.url;
    const success = callbacks.onSuccess;
    context.url = route(original);
    super.load(context, config, { ...callbacks, onSuccess: (response, stats, ctx, details) => {
      // Relative Adressen im Manifest beziehen sich auf die echte Adresse, auch nach Weiterleitungen.
      response.url = details?.getResponseHeader?.('X-Final-Url') || original;
      context.url = original;
      success(response, stats, ctx, details);
    } });
  }
}
function playHls(url) {
  const hls = new Hls({ loader: RoutedLoader, enableWorker: false, maxBufferLength: 60, backBufferLength: 60 });
  hls.on(Hls.Events.MANIFEST_PARSED, () => menus(
    { entries: hls.levels.map((level, i) => [i, level.height ? level.height + 'p' : Math.round(level.bitrate / 1000) + ' kbit/s']).reverse(), set: i => { hls.currentLevel = i; } },
    { entries: hls.audioTracks.map((track, i) => [i, track.name || track.lang || 'Spur ' + (i + 1)]), chosen: hls.audioTrack, set: i => { hls.audioTrack = i; } }));
  hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, () => { $('audioBox').hidden = hls.audioTracks.length < 2; options($('audio'), hls.audioTracks.map((t, i) => [i, t.name || t.lang || 'Spur ' + (i + 1)]), hls.audioTrack, i => { hls.audioTrack = i; }); });
  hls.on(Hls.Events.ERROR, (_, data) => {
    if (!data.fatal) return;
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR && recoveries++ < 3) hls.recoverMediaError();
    else fail(data.response?.code === 403 || data.response?.code === 410 ? 'Der Link ist abgelaufen. Lade die ursprüngliche Seite neu und öffne das Video noch einmal.' : 'Das Video konnte nicht geladen werden.');
  });
  hls.loadSource(url); hls.attachMedia(video);
  dispose = () => hls.destroy();
}
async function playDash(url) {
  shaka.polyfill.installAll();
  const player = new shaka.Player();
  dispose = () => player.destroy();
  const net = player.getNetworkingEngine();
  net.registerRequestFilter((_, request) => { request.uris = request.uris.map(uri => uri.startsWith('http') && !uri.startsWith(location.origin) ? location.origin + route(uri) : uri); });
  net.registerResponseFilter((_, response) => { response.uri = response.headers['x-final-url'] || new URL(response.uri).searchParams.get('u') || response.uri; });
  player.addEventListener('error', e => { console.warn('Player', e.detail?.code, e.detail?.data); fail('Das Video konnte nicht geladen werden.'); });
  await player.attach(video);
  await player.load(url);
  const tracks = [...new Map(player.getVideoTracks().filter(t => t.height).map(t => [t.height, t])).values()].sort((a, b) => b.height - a.height);
  const sounds = [...new Map(player.getAudioTracks().map(t => [t.language + '|' + (t.label || ''), t])).values()];
  menus({ entries: tracks.map((t, i) => [i, t.height + 'p']), set: i => { player.configure({ abr: { enabled: i < 0 } }); if (i >= 0) player.selectVideoTrack(tracks[i], true); } },
    { entries: sounds.map((t, i) => [i, t.label || t.language]), chosen: Math.max(0, sounds.findIndex(t => t.active)), set: i => player.selectAudioTrack(sounds[i]) });
}
function playFile(url) { video.src = route(url); menus({ entries: [], set() {} }, { entries: [], chosen: 0, set() {} }); dispose = () => video.removeAttribute('src'); }

async function start() {
  dispose(); recoveries = 0; $('error').hidden = true;
  try { await ({ hls: playHls, dash: playDash }[source.type] || playFile)(source.url); video.play().catch(() => {}); }
  catch (error) { console.warn('Player', error.code, String(error.data || error)); fail('Das Video konnte nicht geladen werden.'); }
}
video.addEventListener('error', () => { if (source?.type === 'file') fail('Dieses Videoformat kann nicht abgespielt werden, oder der Link ist abgelaufen.'); });
// Auch als Vorgabe setzen, sonst springt das Tempo nach „Erneut versuchen“ auf 1× zurück.
$('speed').onchange = () => { video.defaultPlaybackRate = video.playbackRate = Number($('speed').value); };
$('pip').onclick = () => video.requestPictureInPicture().catch(() => {});
$('retry').onclick = start;
addEventListener('keydown', e => {
  if (e.target instanceof HTMLSelectElement || e.ctrlKey || e.altKey) return;
  const step = { ArrowLeft: -10, ArrowRight: 10 }[e.key];
  if (step) { e.preventDefault(); video.currentTime += step; }
  else if (e.key === 'f') document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
  else if (e.key === ' ' && e.target !== video && !(e.target instanceof HTMLButtonElement)) { e.preventDefault(); video.paused ? video.play() : video.pause(); }
});
window.chrome.webview.addEventListener('message', ({ data }) => { source = data; document.title = data.title || 'Player'; start(); });
window.chrome.webview.postMessage('ready');
