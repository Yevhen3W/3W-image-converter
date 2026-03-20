"use client";

import { useState, useRef, useCallback } from "react";
import JSZip from "jszip";

type OutputFormat = "png" | "jpeg" | "webp";

interface ImageFile {
  id: string;
  file: File;
  name: string;
  thumbnail: string;
  width: number;
  height: number;
  status: "pending" | "converting" | "done" | "error";
  convertedBlob?: Blob;
  convertedUrl?: string;
}

const BATCH_SIZE = 3;
const THUMB_MAX = 80;

const FORMAT_OPTIONS: { value: OutputFormat; label: string; ext: string }[] = [
  { value: "jpeg", label: "JPG", ext: ".jpg" },
  { value: "png", label: "PNG", ext: ".png" },
  { value: "webp", label: "WebP", ext: ".webp" },
];

function stripExtension(filename: string): string {
  return filename.replace(/\.[^.]+$/, "");
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getExtForFormat(format: OutputFormat): string {
  return FORMAT_OPTIONS.find((f) => f.value === format)!.ext;
}

function createThumbnail(img: HTMLImageElement): string {
  const scale = Math.min(THUMB_MAX / img.naturalWidth, THUMB_MAX / img.naturalHeight, 1);
  const w = Math.round(img.naturalWidth * scale);
  const h = Math.round(img.naturalHeight * scale);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  c.getContext("2d")!.drawImage(img, 0, 0, w, h);
  return c.toDataURL("image/jpeg", 0.6);
}

function yieldToMain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export default function ImageConverter() {
  const [files, setFiles] = useState<ImageFile[]>([]);
  const [outputFormat, setOutputFormat] = useState<OutputFormat>("jpeg");
  const [quality, setQuality] = useState(92);
  const [isDragging, setIsDragging] = useState(false);
  const [isConverting, setIsConverting] = useState(false);
  const [conversionDone, setConversionDone] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [isZipping, setIsZipping] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef(false);

  const loadImage = useCallback(
    (file: File): Promise<ImageFile> =>
      new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
          const thumb = createThumbnail(img);
          URL.revokeObjectURL(url);
          resolve({
            id: crypto.randomUUID(),
            file,
            name: file.name,
            thumbnail: thumb,
            width: img.naturalWidth,
            height: img.naturalHeight,
            status: "pending",
          });
        };
        img.onerror = () => {
          URL.revokeObjectURL(url);
          reject(new Error(`Failed to load ${file.name}`));
        };
        img.src = url;
      }),
    []
  );

  const addFiles = useCallback(
    async (fileList: FileList | File[]) => {
      const imageFiles = Array.from(fileList).filter((f) =>
        f.type.startsWith("image/")
      );
      if (imageFiles.length === 0) return;

      setConversionDone(false);

      const loaded = await Promise.all(
        imageFiles.map((f) => loadImage(f).catch(() => null))
      );
      const valid = loaded.filter(Boolean) as ImageFile[];
      setFiles((prev) => [...prev, ...valid]);
    },
    [loadImage]
  );

  const removeFile = useCallback((id: string) => {
    setFiles((prev) => {
      const file = prev.find((f) => f.id === id);
      if (file?.convertedUrl) URL.revokeObjectURL(file.convertedUrl);
      return prev.filter((f) => f.id !== id);
    });
  }, []);

  const clearAll = useCallback(() => {
    files.forEach((f) => {
      if (f.convertedUrl) URL.revokeObjectURL(f.convertedUrl);
    });
    setFiles([]);
    setConversionDone(false);
    setProgress({ done: 0, total: 0 });
  }, [files]);

  const convertSingle = useCallback(
    (imageFile: ImageFile, format: OutputFormat, q: number): Promise<Blob> =>
      new Promise((resolve, reject) => {
        const url = URL.createObjectURL(imageFile.file);
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement("canvas");
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext("2d")!;

          if (format === "jpeg") {
            ctx.fillStyle = "#FFFFFF";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
          }

          ctx.drawImage(img, 0, 0);
          canvas.toBlob(
            (blob) => {
              URL.revokeObjectURL(url);
              canvas.width = 0;
              canvas.height = 0;
              if (blob) resolve(blob);
              else reject(new Error("Conversion failed"));
            },
            `image/${format}`,
            q / 100
          );
        };
        img.onerror = () => {
          URL.revokeObjectURL(url);
          reject(new Error("Failed to load image"));
        };
        img.src = url;
      }),
    []
  );

  const convertAll = useCallback(async () => {
    if (files.length === 0) return;
    abortRef.current = false;
    setIsConverting(true);
    setConversionDone(false);
    setProgress({ done: 0, total: files.length });

    setFiles((prev) =>
      prev.map((f) => ({
        ...f,
        status: "pending" as const,
        convertedBlob: undefined,
        convertedUrl: f.convertedUrl
          ? (URL.revokeObjectURL(f.convertedUrl), undefined)
          : undefined,
      }))
    );

    const results = new Map<string, { blob?: Blob; url?: string; error?: boolean }>();
    let completed = 0;

    for (let i = 0; i < files.length; i += BATCH_SIZE) {
      if (abortRef.current) break;

      const batch = files.slice(i, i + BATCH_SIZE);

      setFiles((prev) =>
        prev.map((f) =>
          batch.some((b) => b.id === f.id) && !results.has(f.id)
            ? { ...f, status: "converting" as const }
            : f
        )
      );

      const batchResults = await Promise.allSettled(
        batch.map(async (file) => {
          if (abortRef.current) throw new Error("Cancelled");
          const blob = await convertSingle(file, outputFormat, quality);
          return { id: file.id, blob };
        })
      );

      for (let j = 0; j < batchResults.length; j++) {
        const result = batchResults[j];
        const file = batch[j];
        if (result.status === "fulfilled") {
          const url = URL.createObjectURL(result.value.blob);
          results.set(file.id, { blob: result.value.blob, url });
        } else {
          results.set(file.id, { error: true });
        }
        completed++;
      }

      setProgress({ done: completed, total: files.length });
      setFiles((prev) =>
        prev.map((f) => {
          const r = results.get(f.id);
          if (!r) return f;
          if (r.error) return { ...f, status: "error" as const };
          return {
            ...f,
            status: "done" as const,
            convertedBlob: r.blob,
            convertedUrl: r.url,
          };
        })
      );

      await yieldToMain();
    }

    setIsConverting(false);
    if (!abortRef.current) setConversionDone(true);
  }, [files, outputFormat, quality, convertSingle]);

  const cancelConversion = useCallback(() => {
    abortRef.current = true;
  }, []);

  const downloadSingle = useCallback(
    (file: ImageFile) => {
      if (!file.convertedUrl) return;
      const a = document.createElement("a");
      a.href = file.convertedUrl;
      a.download = stripExtension(file.name) + getExtForFormat(outputFormat);
      a.click();
    },
    [outputFormat]
  );

  const downloadAll = useCallback(async () => {
    const doneFiles = files.filter(
      (f) => f.status === "done" && f.convertedBlob
    );
    if (doneFiles.length === 0) return;

    if (doneFiles.length === 1) {
      downloadSingle(doneFiles[0]);
      return;
    }

    setIsZipping(true);
    const zip = new JSZip();
    for (const f of doneFiles) {
      const name = stripExtension(f.name) + getExtForFormat(outputFormat);
      zip.file(name, f.convertedBlob!);
    }
    const blob = await zip.generateAsync({ type: "blob" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "3w-converted-images.zip";
    a.click();
    URL.revokeObjectURL(url);
    setIsZipping(false);
  }, [files, outputFormat, downloadSingle]);

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragging(false);
      addFiles(e.dataTransfer.files);
    },
    [addFiles]
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  const doneCount = files.filter((f) => f.status === "done").length;
  const errorCount = files.filter((f) => f.status === "error").length;
  const hasPending = files.some((f) => f.status === "pending");
  const progressPct =
    progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;

  return (
    <div className="flex flex-col flex-1">
      {/* Header */}
      <header className="border-b border-zinc-200 dark:border-zinc-800 bg-white/80 dark:bg-zinc-950/80 backdrop-blur-sm sticky top-0 z-10">
        <div className="max-w-5xl mx-auto px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-blue-600 flex items-center justify-center">
              <svg
                width="20"
                height="20"
                viewBox="0 0 24 24"
                fill="none"
                stroke="white"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <path d="m21 15-5-5L5 21" />
              </svg>
            </div>
            <h1 className="text-lg font-semibold tracking-tight">
              3W Image Converter
            </h1>
          </div>
          {files.length > 0 && !isConverting && (
            <button
              onClick={clearAll}
              className="text-sm text-zinc-500 hover:text-red-500 transition-colors cursor-pointer"
            >
              Clear all
            </button>
          )}
        </div>
      </header>

      <main className="flex-1 max-w-5xl mx-auto w-full px-6 py-8 flex flex-col gap-6">
        {/* Drop zone */}
        <div
          onDrop={handleDrop}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onClick={() => !isConverting && inputRef.current?.click()}
          className={`
            relative rounded-2xl border-2 border-dashed transition-all
            flex flex-col items-center justify-center gap-3 text-center
            ${files.length === 0 ? "py-20" : "py-10"}
            ${isConverting ? "pointer-events-none opacity-50" : "cursor-pointer"}
            ${
              isDragging
                ? "border-blue-500 bg-blue-50 dark:bg-blue-950/20"
                : "border-zinc-300 dark:border-zinc-700 hover:border-blue-400 hover:bg-zinc-50 dark:hover:bg-zinc-900/50"
            }
          `}
        >
          <input
            ref={inputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <div className="w-12 h-12 rounded-full bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center">
            <svg
              width="24"
              height="24"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="text-zinc-400"
            >
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="17 8 12 3 7 8" />
              <line x1="12" y1="3" x2="12" y2="15" />
            </svg>
          </div>
          <div>
            <p className="text-sm font-medium text-zinc-700 dark:text-zinc-300">
              Drop images here or{" "}
              <span className="text-blue-600 dark:text-blue-400">browse</span>
            </p>
            <p className="text-xs text-zinc-400 mt-1">
              PNG, JPG, WebP, GIF, BMP, SVG, AVIF
            </p>
          </div>
        </div>

        {/* Controls */}
        {files.length > 0 && (
          <div className="flex flex-col gap-3 p-4 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
            <div className="flex flex-wrap items-center gap-4">
              <div className="flex items-center gap-2">
                <label className="text-sm font-medium text-zinc-600 dark:text-zinc-400 whitespace-nowrap">
                  Convert to
                </label>
                <div className="flex rounded-lg overflow-hidden border border-zinc-300 dark:border-zinc-700">
                  {FORMAT_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      disabled={isConverting}
                      onClick={() => {
                        setOutputFormat(opt.value);
                        setConversionDone(false);
                      }}
                      className={`px-4 py-1.5 text-sm font-medium transition-colors cursor-pointer disabled:cursor-not-allowed ${
                        outputFormat === opt.value
                          ? "bg-blue-600 text-white"
                          : "bg-white dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-700"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {outputFormat !== "png" && (
                <div className="flex items-center gap-2">
                  <label className="text-sm font-medium text-zinc-600 dark:text-zinc-400">
                    Quality
                  </label>
                  <input
                    type="range"
                    min={10}
                    max={100}
                    value={quality}
                    disabled={isConverting}
                    onChange={(e) => {
                      setQuality(Number(e.target.value));
                      setConversionDone(false);
                    }}
                    className="w-28 accent-blue-600"
                  />
                  <span className="text-sm tabular-nums text-zinc-500 w-8 text-right">
                    {quality}%
                  </span>
                </div>
              )}

              <div className="ml-auto flex items-center gap-3">
                <span className="text-sm text-zinc-500">
                  {files.length} image{files.length !== 1 && "s"}
                </span>

                {isConverting ? (
                  <button
                    onClick={cancelConversion}
                    className="px-5 py-2 rounded-lg text-sm font-semibold bg-red-600 text-white hover:bg-red-700 active:scale-[0.98] shadow-sm transition-all cursor-pointer"
                  >
                    Cancel
                  </button>
                ) : (
                  <button
                    onClick={convertAll}
                    disabled={!hasPending && !conversionDone}
                    className={`
                      px-5 py-2 rounded-lg text-sm font-semibold transition-all cursor-pointer
                      ${
                        !hasPending && !conversionDone
                          ? "bg-zinc-200 dark:bg-zinc-700 text-zinc-400 cursor-not-allowed"
                          : "bg-blue-600 text-white hover:bg-blue-700 active:scale-[0.98] shadow-sm"
                      }
                    `}
                  >
                    {conversionDone ? "Re-convert" : "Convert All"}
                  </button>
                )}

                {conversionDone && doneCount > 0 && (
                  <button
                    onClick={downloadAll}
                    disabled={isZipping}
                    className="px-5 py-2 rounded-lg text-sm font-semibold bg-emerald-600 text-white hover:bg-emerald-700 active:scale-[0.98] shadow-sm transition-all cursor-pointer disabled:opacity-60 disabled:cursor-wait"
                  >
                    {isZipping
                      ? "Zipping..."
                      : doneCount > 1
                        ? `Download All (${doneCount})`
                        : "Download"}
                  </button>
                )}
              </div>
            </div>

            {/* Progress bar */}
            {isConverting && (
              <div className="flex items-center gap-3">
                <div className="flex-1 h-2 rounded-full bg-zinc-200 dark:bg-zinc-700 overflow-hidden">
                  <div
                    className="h-full bg-blue-600 rounded-full transition-all duration-300 ease-out"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <span className="text-xs tabular-nums text-zinc-500 whitespace-nowrap">
                  {progress.done} / {progress.total}
                </span>
              </div>
            )}

            {/* Summary after conversion */}
            {conversionDone && (doneCount > 0 || errorCount > 0) && (
              <p className="text-xs text-zinc-500">
                {doneCount > 0 && (
                  <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                    {doneCount} converted
                  </span>
                )}
                {errorCount > 0 && (
                  <>
                    {doneCount > 0 && " · "}
                    <span className="text-red-500 font-medium">
                      {errorCount} failed
                    </span>
                  </>
                )}
                {" · "}processed in batches of {BATCH_SIZE}
              </p>
            )}
          </div>
        )}

        {/* File list */}
        {files.length > 0 && (
          <div className="grid gap-3">
            {files.map((file) => (
              <div
                key={file.id}
                className="flex items-center gap-4 p-3 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 group"
              >
                <div className="w-14 h-14 rounded-lg overflow-hidden bg-zinc-100 dark:bg-zinc-800 flex-shrink-0">
                  <img
                    src={file.thumbnail}
                    alt={file.name}
                    className="w-full h-full object-cover"
                  />
                </div>

                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-zinc-800 dark:text-zinc-200 truncate">
                    {file.name}
                  </p>
                  <p className="text-xs text-zinc-400 mt-0.5">
                    {file.width} × {file.height} &middot;{" "}
                    {formatFileSize(file.file.size)}
                    {file.convertedBlob && (
                      <>
                        {" "}
                        &rarr; {formatFileSize(file.convertedBlob.size)}
                      </>
                    )}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  {file.status === "converting" && (
                    <div className="w-5 h-5 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
                  )}
                  {file.status === "done" && (
                    <>
                      <svg
                        width="18"
                        height="18"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="text-emerald-500"
                      >
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                      <button
                        onClick={() => downloadSingle(file)}
                        className="text-xs text-blue-600 hover:text-blue-700 font-medium cursor-pointer"
                      >
                        Download
                      </button>
                    </>
                  )}
                  {file.status === "error" && (
                    <span className="text-xs text-red-500 font-medium">
                      Failed
                    </span>
                  )}
                </div>

                <button
                  onClick={() => removeFile(file.id)}
                  disabled={isConverting}
                  className="opacity-0 group-hover:opacity-100 transition-opacity text-zinc-400 hover:text-red-500 cursor-pointer disabled:cursor-not-allowed"
                >
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Empty state */}
        {files.length === 0 && (
          <p className="text-center text-sm text-zinc-400 dark:text-zinc-500">
            Everything runs locally in your browser — your images never leave
            your device.
          </p>
        )}
      </main>

      <footer className="border-t border-zinc-200 dark:border-zinc-800 py-4">
        <p className="text-center text-xs text-zinc-400">
          3W Image Converter &middot; 100% client-side &middot; No uploads
        </p>
      </footer>
    </div>
  );
}
