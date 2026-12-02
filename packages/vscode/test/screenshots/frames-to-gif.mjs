// node test/screenshots/frames-to-gif.mjs <frames folder> <out.gif> [width] [speed]
// speed N keeps every Nth frame, so the GIF plays N times faster than it was recorded.
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const [dir, out, width = '960', speed = '1'] = process.argv.slice(2);
if (!dir || !out) throw new Error('usage: frames-to-gif.mjs <frames folder> <out.gif> [width] [speed]');
const pick = Number(speed) > 1 ? `select=not(mod(n\\,${Number(speed)})),setpts=N/4/TB,` : '';
execFileSync(
  'ffmpeg',
  ['-y', '-framerate', '4', '-i', path.join(dir, 'f%05d.jpg'), '-vf', `${pick}crop=iw:ih-30:0:30,drawbox=x=0:y=600:w=350:h=200:color=0x181818:t=fill,scale=${width}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128[p];[b][p]paletteuse=dither=bayer:bayer_scale=4`, out],
  { stdio: 'inherit' },
);
