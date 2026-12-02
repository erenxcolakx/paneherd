// A short sound when a pane needs you.
//
// The editor has no audio API for extensions, so the operating system plays one
// of its own stock sounds: nothing is bundled, downloaded or sent anywhere.
// It runs where the extension runs; over Remote-SSH, WSL or a container that is
// another machine, so the extension stays quiet there.

import { execFile } from 'node:child_process';

export type SoundSetting = 'off' | 'finished' | 'needsYou';

export const SOUND_SETTINGS: readonly SoundSetting[] = ['off', 'finished', 'needsYou'];

export interface PlayCommand {
  command: string;
  args: string[];
}

/** Whether a pane in this state gets a sound under the setting. */
export function soundWanted(setting: SoundSetting, state: string): boolean {
  return setting === 'needsYou' ? state === 'permission' || state === 'question' || state === 'finished' : setting === 'finished' && state === 'finished';
}

/**
 * The commands to try, best first, for a platform. Windows plays its default beep
 * through rundll32, which starts in a fraction of the time PowerShell does (seconds on
 * a busy machine); macOS has afplay and its system sounds everywhere; Linux has no
 * sure thing, so a few common players are tried in turn.
 */
export function playCommands(platform: NodeJS.Platform): PlayCommand[] {
  if (platform === 'win32') return [{ command: 'rundll32', args: ['cmdext.dll,MessageBeepStub'] }];
  if (platform === 'darwin') return [{ command: 'afplay', args: ['/System/Library/Sounds/Glass.aiff'] }];
  return [
    { command: 'canberra-gtk-play', args: ['-i', 'complete'] },
    { command: 'paplay', args: ['/usr/share/sounds/freedesktop/stereo/complete.oga'] },
    { command: 'pw-play', args: ['/usr/share/sounds/freedesktop/stereo/complete.oga'] },
    { command: 'aplay', args: ['-q', '/usr/share/sounds/alsa/Front_Center.wav'] },
  ];
}

type Run = (command: string, args: string[], done: (error: Error | null) => void) => void;

const run: Run = (command, args, done) => {
  execFile(command, args, { timeout: 5000, windowsHide: true }, (error) => done(error));
};

/** Plays the first command that works. Never throws: a missing player just means no sound. */
export function playSound(platform: NodeJS.Platform = process.platform, runner: Run = run): Promise<boolean> {
  const commands = playCommands(platform);
  return new Promise((resolve) => {
    const next = (i: number) => {
      const c = commands[i];
      if (!c) return resolve(false);
      runner(c.command, c.args, (error) => (error ? next(i + 1) : resolve(true)));
    };
    next(0);
  });
}

/** `paneherd.notifications` and `paneherd.sound` together: what the sidebar's bell shows and switches. */
export interface Alerts {
  notifications: boolean;
  sound: SoundSetting;
}

/** The bell is on only when both are: a notification and a sound when a pane needs you. */
export function alertsOn(a: Alerts): boolean {
  return a.notifications && a.sound !== 'off';
}

/**
 * What a click on the bell writes. On turns both on, with the sound choice from before it was
 * turned off (a pane ending its turn, asking or needing permission, if there was none); off turns
 * both off and hands back the sound choice to keep for next time.
 */
export function toggleAlerts(a: Alerts, lastSound: SoundSetting | undefined): { next: Alerts; keep: SoundSetting | undefined } {
  if (alertsOn(a)) return { next: { notifications: false, sound: 'off' }, keep: a.sound };
  const sound = a.sound !== 'off' ? a.sound : lastSound && lastSound !== 'off' ? lastSound : 'needsYou';
  return { next: { notifications: true, sound }, keep: lastSound };
}

/**
 * Turns a burst of panes needing you into one sound. The first one plays at once;
 * anything within `gapMs` of it is part of the same burst.
 */
export class SoundGate {
  #last = Number.NEGATIVE_INFINITY;
  readonly #gapMs: number;

  constructor(gapMs = 3000) {
    this.#gapMs = gapMs;
  }

  allow(now: number): boolean {
    if (now - this.#last < this.#gapMs) return false;
    this.#last = now;
    return true;
  }
}
