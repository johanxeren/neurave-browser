// Baut die Oberfläche: gemeinsame Skripte, Player-Bibliotheken und Werbeschutz mit mitgelieferten Filtern.
import { build } from 'esbuild';
import { cp, mkdir, writeFile } from 'node:fs/promises';
import { FiltersEngine } from '@ghostery/adblocker';
import { load } from './blocklist.mjs';
const out = 'windows/ui/vendor';
await mkdir(out, { recursive: true });
await build({ entryPoints: ['engine/worker.js'], bundle: true, minify: true, format: 'iife', target: 'chrome120', outfile: out + '/adblock.worker.js' });
await build({ entryPoints: ['engine/save.worker.js'], bundle: true, minify: true, format: 'iife', target: 'chrome120', outfile: out + '/save.worker.js' });
await cp('shared/detect.js', out + '/detect.js');
await cp('shared/media.js', out + '/media.js');
await cp('node_modules/hls.js/dist/hls.min.js', out + '/hls.min.js');
await cp('node_modules/shaka-player/dist/shaka-player.compiled.js', out + '/shaka.js');
await writeFile(out + '/adblock.bin', (await FiltersEngine.fromPrebuiltAdsAndTracking(fetch)).serialize());
await writeFile(out + '/hosts.txt', [...(await load('werbung')).hosts].sort().join('\n'));
