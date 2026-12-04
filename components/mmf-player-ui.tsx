'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import { SmafFile, MaPlayer } from '@/lib/smaf';
import type { SmafNote } from '@/lib/smaf';
import PianoRoll from '@/components/piano-roll';

type PlayerState = 'idle' | 'playing' | 'paused' | 'stopped';

interface SongInfo {
  title: string;
  artist: string;
  writer: string;
  copyright: string;
  duration: number; // milliseconds (actually rendered length)
  notes: SmafNote[];
}

const RENDER_SAMPLE_RATE = 44100;
const RENDER_CHUNK_FRAMES = 4096;

export default function MMFPlayerUI() {
  const [song, setSong] = useState<SongInfo | null>(null);
  const [fileName, setFileName] = useState<string>('');
  const [fileSize, setFileSize] = useState<number>(0);
  const [error, setError] = useState<string>('');
  const [isDragging, setIsDragging] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [playerState, setPlayerState] = useState<PlayerState>('idle');
  const [progress, setProgress] = useState(0);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const pcmRef = useRef<Float32Array | null>(null); // interleaved stereo, RENDER_SAMPLE_RATE
  const pcmFramesRef = useRef(0);
  const bufferRef = useRef<AudioBuffer | null>(null);
  const sourceRef = useRef<AudioBufferSourceNode | null>(null);
  const startedAtRef = useRef(0); // audioCtx.currentTime when the current source started
  const offsetRef = useRef(0); // playback offset in seconds (pause position)

  const durationSec = song ? song.duration / 1000 : 0;

  // Detach and stop the current source node, if any. Its onended is
  // neutralised first so a manual pause/stop is not mistaken for the
  // song ending on its own.
  const teardownSource = useCallback(() => {
    const src = sourceRef.current;
    if (src) {
      sourceRef.current = null;
      src.onended = null;
      try {
        src.stop();
      } catch {
        // already stopped
      }
      src.disconnect();
    }
  }, []);

  const stopPlayback = useCallback(() => {
    teardownSource();
    offsetRef.current = 0;
  }, [teardownSource]);

  // Clean up the AudioContext on unmount
  useEffect(() => {
    return () => {
      stopPlayback();
      if (audioCtxRef.current) {
        audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
      }
    };
  }, [stopPlayback]);

  // Progress tracking while playing: position = paused offset + elapsed
  useEffect(() => {
    if (playerState !== 'playing') return;
    let raf = 0;
    const tick = () => {
      const ctx = audioCtxRef.current;
      if (ctx && durationSec > 0) {
        const pos = offsetRef.current + (ctx.currentTime - startedAtRef.current);
        setProgress(Math.min(pos / durationSec, 1));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playerState, durationSec]);

  const handleFile = useCallback(
    async (file: File) => {
      setError('');
      setProgress(0);
      stopPlayback();
      setPlayerState('idle');
      setSong(null);
      pcmRef.current = null;
      pcmFramesRef.current = 0;
      bufferRef.current = null;

      // Validate file extension
      if (!file.name.toLowerCase().endsWith('.mmf') && !file.name.toLowerCase().endsWith('.smaf')) {
        setError('ファイルの拡張子は.mmfまたは.smafである必要があります');
        return;
      }

      setIsProcessing(true);
      try {
        const arrayBuffer = await file.arrayBuffer();
        setFileName(file.name);
        setFileSize(file.size);

        // Parse the SMAF container (metadata + tracks)
        const smaf = new SmafFile();
        if (!smaf.parse(new Uint8Array(arrayBuffer))) {
          setError('有効なSMAFファイルではありません（MMMDヘッダーが見つかりませんでした）');
          return;
        }

        // Build the playback engine; false means there is no score to play
        const player = new MaPlayer();
        if (!player.init(smaf, RENDER_SAMPLE_RATE)) {
          setError(
            '再生できる曲データが含まれていません。このファイルは実際のSMAF形式ではないか、対応していない形式の可能性があります',
          );
          return;
        }

        // Render the whole song offline into an interleaved stereo buffer.
        // The engine can keep producing frames past totalSamples() while
        // voices ring out, so collect chunks dynamically and cap the tail
        // at 2 s past the nominal song end instead of pre-sizing a buffer.
        const maxFrames = player.totalSamples() + RENDER_SAMPLE_RATE * 2;
        const chunk = new Float32Array(RENDER_CHUNK_FRAMES * 2);
        const parts: Float32Array[] = [];
        let frames = 0;
        while (frames < maxFrames) {
          const want = Math.min(RENDER_CHUNK_FRAMES, maxFrames - frames);
          const got = player.render(chunk, want);
          if (got <= 0) break;
          parts.push(chunk.slice(0, got * 2));
          frames += got;
          if (got < want) break;
        }
        if (frames === 0) {
          setError('再生できる曲データが含まれていません');
          return;
        }
        const pcm = new Float32Array(frames * 2);
        let writeAt = 0;
        for (const part of parts) {
          pcm.set(part, writeAt);
          writeAt += part.length;
        }
        pcmRef.current = pcm;
        pcmFramesRef.current = frames;

        setSong({
          title: smaf.title,
          artist: smaf.artist,
          writer: smaf.writer,
          copyright: smaf.copyright,
          duration: (frames / RENDER_SAMPLE_RATE) * 1000,
          notes: player.getNotes(),
        });
      } catch (err) {
        console.error('Error loading MMF file:', err);
        setError(err instanceof Error ? err.message : 'ファイルの解析に失敗しました');
        setSong(null);
      } finally {
        setIsProcessing(false);
      }
    },
    [stopPlayback],
  );

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      handleFile(file);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);

    const file = e.dataTransfer.files[0];
    if (file) {
      handleFile(file);
    }
  };

  const ensureAudioBuffer = (ctx: AudioContext): AudioBuffer | null => {
    if (bufferRef.current) return bufferRef.current;
    const pcm = pcmRef.current;
    const frames = pcmFramesRef.current;
    if (!pcm || frames === 0) return null;
    const buffer = ctx.createBuffer(2, frames, RENDER_SAMPLE_RATE);
    const left = buffer.getChannelData(0);
    const right = buffer.getChannelData(1);
    for (let i = 0; i < frames; i++) {
      left[i] = pcm[i * 2];
      right[i] = pcm[i * 2 + 1];
    }
    bufferRef.current = buffer;
    return buffer;
  };

  const startPlayback = async (fromSec: number) => {
    if (!audioCtxRef.current) {
      audioCtxRef.current = new AudioContext();
    }
    const ctx = audioCtxRef.current;
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    const buffer = ensureAudioBuffer(ctx);
    if (!buffer) return;

    teardownSource();
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination);
    src.onended = () => {
      // Fires only on natural end: pause/stop detach the handler and
      // clear sourceRef before stopping the node.
      if (sourceRef.current !== src) return;
      sourceRef.current = null;
      offsetRef.current = 0;
      setProgress(1);
      setPlayerState('stopped');
    };
    sourceRef.current = src;
    startedAtRef.current = ctx.currentTime;
    offsetRef.current = fromSec;
    src.start(0, fromSec);
    setPlayerState('playing');
  };

  const handlePlayPause = async () => {
    if (!song || isProcessing) return;

    if (playerState === 'playing') {
      // Pause: remember where we are, then stop the source
      const ctx = audioCtxRef.current;
      if (ctx) {
        offsetRef.current = Math.min(
          offsetRef.current + (ctx.currentTime - startedAtRef.current),
          durationSec,
        );
        setProgress(durationSec > 0 ? offsetRef.current / durationSec : 0);
      }
      teardownSource();
      setPlayerState('paused');
    } else if (playerState === 'paused') {
      const from = offsetRef.current >= durationSec ? 0 : offsetRef.current;
      await startPlayback(from);
    } else {
      await startPlayback(0);
    }
  };

  const handleStop = () => {
    stopPlayback();
    setProgress(0);
    setPlayerState('stopped');
  };

  const formatTime = (ms: number): string => {
    const seconds = Math.floor(ms / 1000);
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;
    return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`;
  };

  const formatFileSize = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  return (
    <div className="w-full max-w-3xl mx-auto">
      {/* File upload area */}
      <div
        className={`relative border-2 border-dashed rounded-lg p-12 text-center transition-all ${
          isDragging
            ? 'border-blue-500 bg-blue-50'
            : 'border-gray-300 hover:border-gray-400 bg-white'
        }`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".mmf,.smaf"
          onChange={handleFileSelect}
          className="hidden"
        />

        <div className="space-y-4">
          <div className="text-6xl">🎵</div>
          <div>
            <p className="text-lg font-medium text-gray-700 mb-2">
              MMFファイルをドロップするか、クリックして選択
            </p>
            <p className="text-sm text-gray-500">
              対応形式: .mmf, .smaf
            </p>
          </div>

          <button
            onClick={() => fileInputRef.current?.click()}
            className="px-6 py-3 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 transition-colors shadow-md hover:shadow-lg"
          >
            ファイルを選択
          </button>

          {isProcessing && (
            <p className="text-sm text-gray-500">解析・レンダリング中…</p>
          )}
        </div>
      </div>

      {/* Error display */}
      {error && (
        <div className="mt-6 p-4 bg-red-50 border border-red-200 rounded-lg">
          <p className="text-red-800 font-medium">エラー</p>
          <p className="text-red-600 text-sm mt-1">{error}</p>
        </div>
      )}

      {/* File info and player controls */}
      {song && (
        <div className="mt-6 bg-white rounded-lg shadow-lg overflow-hidden">
          {/* File information */}
          <div className="p-6 bg-gradient-to-r from-purple-500 to-pink-500 text-white">
            <h3 className="text-xl font-bold mb-3">ファイル情報</h3>
            <div className="space-y-2 text-sm">
              <div className="flex items-center space-x-2">
                <span className="font-medium">ファイル名:</span>
                <span>{fileName}</span>
              </div>
              <div className="flex items-center space-x-2">
                <span className="font-medium">サイズ:</span>
                <span>{formatFileSize(fileSize)}</span>
              </div>
              {song.title && (
                <div className="flex items-center space-x-2">
                  <span className="font-medium">曲名:</span>
                  <span>{song.title}</span>
                </div>
              )}
              {song.writer && (
                <div className="flex items-center space-x-2">
                  <span className="font-medium">作曲者:</span>
                  <span>{song.writer}</span>
                </div>
              )}
              {song.artist && (
                <div className="flex items-center space-x-2">
                  <span className="font-medium">アーティスト:</span>
                  <span>{song.artist}</span>
                </div>
              )}
              {song.copyright && (
                <div className="flex items-center space-x-2">
                  <span className="font-medium">著作権:</span>
                  <span>{song.copyright}</span>
                </div>
              )}
              <div className="flex items-center space-x-2">
                <span className="font-medium">長さ:</span>
                <span>{formatTime(song.duration)}</span>
              </div>
              <div className="flex items-center space-x-2">
                <span className="font-medium">音符数:</span>
                <span>{song.notes.length}</span>
              </div>
            </div>
          </div>

          {/* Player controls */}
          <div className="p-6">
            {/* Progress bar */}
            <div className="mb-6">
              <div className="flex justify-between text-sm text-gray-600 mb-2">
                <span>{formatTime(progress * song.duration)}</span>
                <span>{formatTime(song.duration)}</span>
              </div>
              <div className="w-full h-2 bg-gray-200 rounded-full overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-purple-500 to-pink-500 transition-all duration-200"
                  style={{ width: `${progress * 100}%` }}
                />
              </div>
            </div>

            {/* Control buttons */}
            <div className="flex justify-center space-x-4">
              <button
                onClick={handlePlayPause}
                disabled={isProcessing}
                className={`px-8 py-3 rounded-lg font-medium transition-all shadow-md hover:shadow-lg ${
                  playerState === 'playing'
                    ? 'bg-yellow-500 hover:bg-yellow-600 text-white'
                    : 'bg-green-500 hover:bg-green-600 text-white'
                }`}
              >
                {playerState === 'playing' ? '⏸ 一時停止' : '▶ 再生'}
              </button>

              <button
                onClick={handleStop}
                disabled={playerState === 'idle'}
                className={`px-8 py-3 rounded-lg font-medium transition-all shadow-md ${
                  playerState === 'idle'
                    ? 'bg-gray-300 text-gray-500 cursor-not-allowed'
                    : 'bg-red-500 hover:bg-red-600 text-white hover:shadow-lg'
                }`}
              >
                ⏹ 停止
              </button>
            </div>

            {/* Status indicator */}
            <div className="mt-4 text-center">
              <span className={`inline-flex items-center px-3 py-1 rounded-full text-sm font-medium ${
                playerState === 'playing'
                  ? 'bg-green-100 text-green-800'
                  : playerState === 'paused'
                  ? 'bg-yellow-100 text-yellow-800'
                  : 'bg-gray-100 text-gray-800'
              }`}>
                {playerState === 'playing' && '🎵 再生中'}
                {playerState === 'paused' && '⏸ 一時停止中'}
                {playerState === 'idle' && '待機中'}
                {playerState === 'stopped' && '停止'}
              </span>
            </div>
          </div>

          {/* Piano roll visualization */}
          <div className="px-6 pb-6">
            <PianoRoll
              notes={song.notes}
              duration={song.duration}
              progress={progress}
            />
          </div>
        </div>
      )}

      {/* Usage instructions */}
      <div className="mt-8 p-6 bg-blue-50 rounded-lg border border-blue-200">
        <h3 className="text-lg font-bold text-blue-900 mb-3">使い方</h3>
        <ol className="list-decimal list-inside space-y-2 text-sm text-blue-800">
          <li>MMF形式またはSMAF形式の着メロファイルを選択またはドラッグ&ドロップ</li>
          <li>ファイル情報が表示されたら、再生ボタンをクリック</li>
          <li>一時停止ボタンで再生を一時停止、停止ボタンで完全に停止</li>
          <li>進捗バーで現在の再生位置を確認</li>
        </ol>
      </div>
    </div>
  );
}
