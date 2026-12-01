import type { LibraryBundlePreview, LibraryImportMode, LibraryImportReport, AppConfig, Track, KeyName, PpRequest, PpResponse, PcoRequest, PcoResponse, RelinkReport, RemoteNetworkInterface, SpotifyStatus, SpotifyPlaylistResult, SpotifyPlayerCommand, SpotifyPlayerReply, SpotifyPlaylistList, MultitracksResult, SpotifyWaveform, SpotifyWaveformStatus, SpotifyKeyGuess } from '@shared/types';

export {};

declare global {
  const __APP_VERSION__: string;

  interface Window {
    runway: {
      config: {
        get: () => Promise<AppConfig>;
        set: (config: AppConfig) => Promise<boolean>;
        export: () => Promise<{ ok: boolean; path?: string; reason?: string; waveforms?: number }>;
        import: () => Promise<{ ok: boolean; reason?: string; report?: RelinkReport; waveforms?: number }>;
        relink: (opts?: { extraFolders?: string[] }) => Promise<RelinkReport>;
        exportLibrary: () => Promise<{
          ok: boolean; reason?: string; bundleDir?: string;
          playlists?: number; tracks?: number; pads?: number; missingFiles?: string[];
          spotifyPlaylists?: number; waveforms?: number;
        }>;
        previewLibrary: () => Promise<{ ok: boolean; reason?: string; preview?: LibraryBundlePreview }>;
        importLibrary: (bundleDir: string, mode: LibraryImportMode) =>
          Promise<{ ok: boolean; reason?: string; report?: LibraryImportReport; relink?: RelinkReport }>;
      };
      files: {
        pickAudio: (multi?: boolean) => Promise<string[]>;
        pickFolder: () => Promise<string | null>;
        scanFolder: (folderPath: string) => Promise<Array<{ filePath: string; metadata: Partial<Track> }>>;
        readMetadata: (filePath: string) => Promise<Partial<Track>>;
        importFile: (srcPath: string) => Promise<string>;
        importPad: (srcPath: string) => Promise<string>;
        scanPadFolder: (
          folderPath: string,
          mode?: 'major' | 'minor' | null,
        ) => Promise<Array<{ filePath: string; key: KeyName }>>;
        iTunesArtLookup: (
          artist: string,
          title: string,
        ) => Promise<{ artworkUrl: string; albumName: string } | null>;
        iTunesCandidatesLookup: (
          artist: string,
          title: string,
        ) => Promise<Array<{ artworkUrl: string; albumName: string; artistName: string; trackName: string }>>;
        spotifyLookup: (
          artist: string,
          title: string,
          creds: { clientId: string; clientSecret: string },
        ) => Promise<{ key?: string; bpm?: number; albumArtUrl?: string; reason?: string } | null>;
        getsongbpmLookup: (
          artist: string,
          title: string,
          apiKey: string,
        ) => Promise<{ key?: string; bpm?: number; sig?: string; url?: string; reason?: string } | null>;
        multitracksLookup: (
          artist: string,
          title: string,
          durationSec?: number,
        ) => Promise<MultitracksResult>;
        multitracksTempo: (
          artist: string,
          title: string,
          durationSec?: number,
        ) => Promise<{ bpm?: number; sig?: string; key?: string; url?: string; title?: string; artist?: string; score?: number; reason?: string }>;
        libraryPaths: () => Promise<{ audioDir: string; padsDir: string; userDataDir: string }>;
        revealFolder: (folderPath: string) => Promise<void>;
        writeWav: (req: { suggestedName: string; bytes: ArrayBuffer }) => Promise<string | null>;
      };
      audio: {
        listDevices: () => Promise<unknown[]>;
      };
      proPresenter: {
        request: (req: PpRequest) => Promise<PpResponse>;
      };
      planningCenter: {
        request: (req: PcoRequest) => Promise<PcoResponse>;
      };
      remote: {
        pushSnapshot: (snap: unknown) => Promise<void>;
        setArt?: (id: string, dataUrl: string) => Promise<void>;
        lanUrls: () => Promise<{ urls: string[]; port: number; status?: { listening: boolean; error?: string; phones: number; pageFound: boolean } }>;
        networkInterfaces: () => Promise<RemoteNetworkInterface[]>;
        onCommand: (callback: (cmd: { type: string; pct?: number; muted?: boolean; key?: string }) => void) => () => void;
      };
      app: {
        openChangelog: () => Promise<{ ok: boolean; reason?: string }>;
        onMenuNavigate: (callback: (path: string) => void) => () => void;
        onMenuOpenChangelog: (callback: () => void) => () => void;
        onMenuSyncNow: (callback: () => void) => () => void;
      };
      tray: {
        update: (snapshot: import('@shared/types').TraySnapshot) => void;
        onShowWindow: (callback: () => void) => () => void;
      };
      spotify: {
        connect: (clientId: string) => Promise<SpotifyStatus>;
        status: () => Promise<SpotifyStatus>;
        health: (appRunning: boolean) => Promise<import('@shared/types').SpotifyHealth>;
        disconnect: () => Promise<SpotifyStatus>;
        readPlaylist: (link: string) => Promise<SpotifyPlaylistResult>;
        player: (cmd: SpotifyPlayerCommand) => Promise<SpotifyPlayerReply>;
        listPlaylists: () => Promise<SpotifyPlaylistList>;
        fetchArt: (url: string) => Promise<{ ok: boolean; dataUrl?: string; reason?: string }>;
        waveformEnable: (on: boolean) => Promise<SpotifyWaveformStatus>;
        waveformStatus: () => Promise<SpotifyWaveformStatus>;
        waveform: (uri: string, hint?: { bpm: number; sig: string } | null) => Promise<SpotifyWaveform | null>;
        /** With `edgesSec`: coverage of just the first and last `edgesSec` seconds. */
        waveformCoverage: (uris: string[], edgesSec?: number) => Promise<Record<string, number>>;
        /** Keys Runway detected by listening, for songs it has heard. */
        waveformKeys: (uris: string[]) => Promise<Record<string, SpotifyKeyGuess>>;
        waveformTempos: (uris: string[]) => Promise<Record<string, number>>;
        waveformClear?: (uri: string) => Promise<void>;
      };
      purchases: {
        openStore: (url: string) => Promise<boolean>;
        appleLookup: (q: { title: string; artist: string; durationMs: number }) => Promise<{
          ok: boolean; url?: string; webUrl?: string; price?: number; currency?: string;
          title?: string; artist?: string; album?: string; durationMs?: number; reason?: string;
        }>;
        find: (sinceMs: number) => Promise<{ files: string[]; zips: number; reason?: string }>;
      };
      diagnostics: {
        appendTimingLog: (line: string) => void;
        revealTimingLog: () => Promise<{ ok: boolean; path?: string; reason?: string }>;
        appendDiagLog?: (line: string) => void;
        revealDiagLog?: () => Promise<{ ok: boolean; path?: string }>;
        copyDiagLog?: () => Promise<{ ok: boolean; lines?: number }>;
        spotifyTimingTest: (track?: string) => Promise<{
          ok: boolean; reason?: string; track?: string;
          runs?: Array<{ rawErrorMs: number; correctedErrorMs: number; jitterMs: number; commandMs: number; samples: number; loadMs: number }>;
        }>;
      };
    };
  }
}
