import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AudioLines, Languages, List, Mic, Pause, Play, Tag, Trash2, Upload, Wand2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { api } from "../../lib/api";
import { Button, IconBtn, Modal, PageHeader, SectionCard, SelectField, TextAreaField, TextField } from "../../components/ui";
import { voiceOptions } from "./flow/nodeMeta";
import { tr } from "../../i18n";
import { LoadError } from "../../components/feedback";
import { fmtDateTime } from "../../lib/datetime";

type PromptRow = {
  source: "prompt" | "cache";
  id: string;
  name: string;
  language: string;
  ttsText: string | null;
  filePath: string | null;
  voice?: string | null;
  createdAt?: string | null;
  expiresAt?: string | null;
};

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    return fmtDateTime(iso);
  } catch {
    return "—";
  }
}

async function uploadPromptFile(opts: {
  file: File;
  name?: string;
  language?: string;
  ttsText?: string;
  promptId?: string;
}) {
  const fd = new FormData();
  // Fields before file so @fastify/multipart attaches them to file.fields
  if (opts.name) fd.append("name", opts.name);
  if (opts.language) fd.append("language", opts.language);
  if (opts.ttsText) fd.append("ttsText", opts.ttsText);
  fd.append("file", opts.file);
  const url = opts.promptId
    ? `/api/v1/admin/prompts/${opts.promptId}/upload`
    : "/api/v1/admin/prompts/upload";
  const res = await fetch(url, { method: "POST", body: fd, credentials: "include" });
  if (!res.ok) {
    const err = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? res.statusText);
  }
  return res.json();
}

export function PromptsPage() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<HTMLInputElement>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const [name, setName] = useState("");
  const [ttsText, setTtsText] = useState("");
  const [language, setLanguage] = useState<"en" | "tr">("tr");
  const [voice, setVoice] = useState("female");
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [replaceId, setReplaceId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PromptRow | null>(null);
  const [playingId, setPlayingId] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [formOpen, setFormOpen] = useState(false);

  useEffect(() => {
    return () => {
      if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
    };
  }, []);

  function clearBlob() {
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
  }

  async function playPrompt(id: string) {
    const audio = audioRef.current;
    if (!audio) return;
    if (playingId === id) {
      if (isPlaying) {
        audio.pause();
        setIsPlaying(false);
      } else {
        void audio
          .play()
          .then(() => setIsPlaying(true))
          .catch((e) => toast.error(tr("Playback failed: {{v0}}", { v0: (e as Error).message })));
      }
      return;
    }
    try {
      audio.pause();
      clearBlob();
      const res = await fetch(`/api/v1/admin/prompts/${id}/stream`, {
        credentials: "include",
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const blob = await res.blob();
      if (blob.size < 64) throw new Error(tr("Audio file is empty"));
      const url = URL.createObjectURL(blob);
      blobUrlRef.current = url;
      audio.src = url;
      await audio.play();
      setPlayingId(id);
      setIsPlaying(true);
    } catch (e) {
      setPlayingId(null);
      setIsPlaying(false);
      toast.error(tr("Playback failed: {{v0}}", { v0: (e as Error).message }));
    }
  }

  // A file or text left over from a cancelled dialog would be sent with the next
  // prompt, so every way of closing it starts the form from scratch.
  function resetForm() {
    setName("");
    setTtsText("");
    setAudioFile(null);
    if (fileRef.current) fileRef.current.value = "";
  }

  function setFormOpenAndReset(open: boolean) {
    if (!open) resetForm();
    setFormOpen(open);
  }

  const list = useQuery({
    queryKey: ["prompts"],
    queryFn: () => api.get<PromptRow[]>("/api/v1/admin/prompts"),
  });
  const ttsStatus = useQuery({
    queryKey: ["tts-status"],
    queryFn: () =>
      api.get<{ ok: boolean; engine?: string; error?: string }>(
        "/api/v1/admin/tts/status",
      ),
    refetchInterval: 30_000,
  });

  const create = useMutation({
    mutationFn: async () => {
      if (audioFile) {
        return uploadPromptFile({
          file: audioFile,
          name: name || audioFile.name.replace(/\.[^.]+$/, ""),
          language,
          ttsText: ttsText || undefined,
        });
      }
      return api.post("/api/v1/admin/prompts", {
        name,
        language,
        ttsText,
        voice,
        synthesize: !!ttsText.trim(),
      });
    },
    onSuccess: () => {
      toast.success(
        audioFile
          ? t("prompts.uploaded", { defaultValue: "Audio uploaded" })
          : t("prompts.saved", { defaultValue: "Prompt saved" }),
      );
      setFormOpenAndReset(false);
      void qc.invalidateQueries({ queryKey: ["prompts"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const synthesize = useMutation({
    mutationFn: (id: string) => api.post(`/api/v1/admin/prompts/${id}/synthesize`, {}),
    onSuccess: () => {
      toast.success(t("prompts.synthesized", { defaultValue: "TTS audio generated" }));
      void qc.invalidateQueries({ queryKey: ["prompts"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const replaceAudio = useMutation({
    mutationFn: ({ id, file }: { id: string; file: File }) =>
      uploadPromptFile({ file, promptId: id }),
    onSuccess: () => {
      toast.success(t("prompts.uploaded", { defaultValue: "Audio uploaded" }));
      setReplaceId(null);
      if (replaceRef.current) replaceRef.current.value = "";
      void qc.invalidateQueries({ queryKey: ["prompts"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.delete(`/api/v1/admin/prompts/${id}`),
    onSuccess: (_data, id) => {
      toast.success(t("prompts.deleted", { defaultValue: "Prompt deleted" }));
      if (playingId === id) {
        audioRef.current?.pause();
        clearBlob();
        setPlayingId(null);
        setIsPlaying(false);
      }
      setPendingDelete(null);
      void qc.invalidateQueries({ queryKey: ["prompts"] });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const ttsBadge = (
    <span className="text-sm text-[var(--text-muted)]">
      {tr("TTS:")}{" "}
      <span className={ttsStatus.data?.ok ? "badge badge-ok" : "badge badge-err"}>
        {ttsStatus.data?.ok
          ? t("prompts.ttsReady", { defaultValue: "ready (EN + TR)" })
          : ttsStatus.data?.error ?? t("prompts.ttsOffline", { defaultValue: "offline" })}
      </span>
    </span>
  );

  return (
    <div className="space-y-6">
      <audio
        ref={audioRef}
        className="hidden"
        preload="auto"
        onEnded={() => setIsPlaying(false)}
        onPause={() => setIsPlaying(false)}
        onPlay={() => setIsPlaying(true)}
      />
      <PageHeader
        icon={Mic}
        title={t("nav.prompts")}
        tone="coral"
        description={tr("Upload WAV or use TTS")}
        actions={ttsBadge}
      />

      <input
        ref={replaceRef}
        type="file"
        accept=".wav,.ulaw,.alaw,.gsm,audio/wav,audio/x-wav,audio/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (replaceAudio.isPending) return;
          if (f && replaceId) replaceAudio.mutate({ id: replaceId, file: f });
        }}
        disabled={replaceAudio.isPending}
      />

      <SectionCard
        title={tr("All prompts")}
        icon={List}
        tone="blue"
        flush
        actions={
          <Button type="button" variant="solid" onClick={() => setFormOpen(true)}>
            {t("common.create", { defaultValue: "Create prompt" })}
          </Button>
        }
      >
        {list.isError ? (
          <LoadError onRetry={() => void list.refetch()} />
        ) : (
        <table className="table">
            <thead>
              <tr>
                <th>{tr("Name / text")}</th>
                <th>{tr("Type")}</th>
                <th>{tr("Lang")}</th>
                <th>{tr("Created")}</th>
                <th>{tr("Expires")}</th>
                <th>{tr("File")}</th>
                <th className="col-actions">{t("common.actions")}</th>
              </tr>
            </thead>
            <tbody>
              {(list.data ?? []).length === 0 ? (
                <tr>
                  <td colSpan={7}>—</td>
                </tr>
              ) : (
                list.data?.map((p) => {
                  const isCache = p.source === "cache";
                  return (
                  <tr key={`${p.source}-${p.id}`}>
                    <td className="max-w-xs truncate" title={p.ttsText ?? p.name}>
                      {p.name}
                    </td>
                    <td>
                      <span className={`badge ${isCache ? "badge-ok" : ""}`}>
                        {isCache
                          ? t("prompts.typeCache", { defaultValue: "Cache" })
                          : t("prompts.typePrompt", { defaultValue: "Prompt" })}
                      </span>
                    </td>
                    <td>{p.language}</td>
                    <td className="whitespace-nowrap text-xs text-[var(--text-muted)]">
                      {fmtDate(p.createdAt)}
                    </td>
                    <td className="whitespace-nowrap text-xs text-[var(--text-muted)]">
                      {isCache ? fmtDate(p.expiresAt) : "—"}
                    </td>
                    <td className="font-mono text-xs">{p.filePath ? tr("yes") : "—"}</td>
                    <td className="col-actions">
                      <div className="btn-icon-row">
                        {p.filePath && (
                          <IconBtn
                            icon={playingId === p.id && isPlaying ? Pause : Play}
                            label={
                              playingId === p.id && isPlaying
                                ? t("prompts.pause", { defaultValue: "Pause" })
                                : t("prompts.play", { defaultValue: "Play" })
                            }
                            primary={playingId === p.id && isPlaying}
                            onClick={() => void playPrompt(p.id)}
                          />
                        )}
                        {!isCache && (
                          <>
                            <IconBtn
                              icon={Upload}
                              label={t("prompts.uploadReplace", { defaultValue: "Upload audio" })}
                              pending={replaceAudio.isPending && replaceAudio.variables?.id === p.id}
                              onClick={() => {
                                if (replaceAudio.isPending && replaceAudio.variables?.id === p.id) return;
                                setReplaceId(p.id);
                                replaceRef.current?.click();
                              }}
                            />
                            <IconBtn
                              icon={Wand2}
                              label={t("prompts.generate", { defaultValue: "Generate TTS" })}
                              disabled={!p.ttsText}
                              pending={synthesize.isPending && synthesize.variables === p.id}
                              onClick={() => {
                                if (synthesize.isPending && synthesize.variables === p.id) return;
                                synthesize.mutate(p.id);
                              }}
                            />
                          </>
                        )}
                        <IconBtn
                          icon={Trash2}
                          label={t("common.delete", { defaultValue: "Delete" })}
                          danger
                          pending={remove.isPending && remove.variables === p.id}
                          onClick={() => {
                            if (remove.isPending && remove.variables === p.id) return;
                            setPendingDelete(p);
                          }}
                        />
                      </div>
                    </td>
                  </tr>
                  );
                })
              )}
            </tbody>
          </table>
        )}
      </SectionCard>

      <Modal
        open={formOpen}
        onOpenChange={setFormOpenAndReset}
        title={t("common.create", { defaultValue: "Create prompt" })}
        maxWidth="44rem"
      >
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim() && !audioFile) {
              toast.error(t("prompts.nameRequired", { defaultValue: "Name is required" }));
              return;
            }
            // A prompt with neither text nor audio has nothing to play.
            if (!ttsText.trim() && !audioFile) {
              toast.error(
                t("prompts.contentRequired", { defaultValue: "Enter the text to speak or choose an audio file" }),
              );
              return;
            }
            if (create.isPending) return;
            create.mutate();
          }}
        >
          <TextField
            label={t("prompts.name", { defaultValue: "Name" })}
            icon={Tag}
            placeholder={t("prompts.name", { defaultValue: "Name" })}
            value={name}
            onChange={(e) => setName(e.target.value)}
            required={!audioFile}
          />
          <div className="grid gap-3 sm:grid-cols-2">
            <SelectField
              label={t("prompts.language", { defaultValue: "Language" })}
              icon={Languages}
              value={language}
              onValueChange={(next) => {
                const lang = next as "en" | "tr";
                setLanguage(lang);
                if (!voiceOptions(lang).some((o) => o.value === voice)) setVoice("female");
              }}
              options={[
                { value: "tr", label: t("langs.tr") },
                { value: "en", label: t("langs.en") },
              ]}
            />
            <SelectField
              label={t("prompts.voice", { defaultValue: "TTS model" })}
              icon={AudioLines}
              value={voice}
              onValueChange={setVoice}
              options={voiceOptions(language, { includeDefault: false })}
            />
          </div>
          <TextAreaField
            label={tr("TTS text")}
            className="min-h-24"
            value={ttsText}
            onChange={(e) => setTtsText(e.target.value)}
            placeholder={t("prompts.ttsPlaceholder", {
              defaultValue: "Optional TTS text — or upload a WAV below",
            })}
          />

          <div className="rounded-lg border border-dashed border-[var(--border)] bg-[var(--bg-soft)] p-4">
            <div className="mb-2 text-sm font-medium">
              {t("prompts.uploadTitle", { defaultValue: "Audio file upload" })}
            </div>
            <p className="mb-3 text-xs text-[var(--text-muted)]">
              {t("prompts.uploadHint", {
                defaultValue: "WAV recommended (mono, 8–22 kHz). Max 25 MB. Used directly in IVR.",
              })}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={fileRef}
                type="file"
                accept=".wav,.ulaw,.alaw,.gsm,audio/wav,audio/x-wav,audio/*"
                className="hidden"
                aria-label={t("prompts.uploadTitle", { defaultValue: "Audio file upload" })}
                onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  setAudioFile(f);
                  if (f && !name.trim()) setName(f.name.replace(/\.[^.]+$/, ""));
                }}
              />
              {/* The browser's own file button is labelled in the browser's language, not the app's. */}
              <Button type="button" onClick={() => fileRef.current?.click()}>
                <Upload size={14} aria-hidden /> {t("prompts.chooseFile", { defaultValue: "Choose file" })}
              </Button>
              {audioFile && (
                <span className="text-sm text-[var(--text-muted)]">
                  {audioFile.name} ({Math.round(audioFile.size / 1024)} {tr("KB)")}
                  <Button
                    type="button"
                    className="ml-2"
                    onClick={() => {
                      setAudioFile(null);
                      if (fileRef.current) fileRef.current.value = "";
                    }}
                  >
                    {t("common.clear", { defaultValue: "Clear" })}
                  </Button>
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            <Button variant="solid" className="w-fit" type="submit" pending={create.isPending}>
              {audioFile
                ? t("prompts.createWithUpload", { defaultValue: "Create with audio file" })
                : ttsText.trim()
                  ? t("prompts.createAndSpeak", { defaultValue: "Create + generate TTS" })
                  : t("common.create")}
            </Button>
          </div>
        </form>
      </Modal>

      {pendingDelete ? (
        <Modal
          open
          onOpenChange={(open) => {
            if (!open && !remove.isPending) setPendingDelete(null);
          }}
          dismissable={!remove.isPending}
          className="max-w-md"
          title={
            pendingDelete.source === "cache"
              ? t("prompts.deleteCacheTitle", { defaultValue: "Delete cache entry?" })
              : t("prompts.deleteTitle", { defaultValue: "Delete prompt?" })
          }
          description={t("prompts.deleteConfirm", {
            name: pendingDelete.name,
            defaultValue: `Delete “${pendingDelete.name}”? The audio file will be removed. This cannot be undone.`,
          })}
          footer={
            <>
              <Button type="button" pending={remove.isPending} onClick={() => setPendingDelete(null)}>
                {t("common.cancel", { defaultValue: "Cancel" })}
              </Button>
              <Button
                variant="solid" color="red"
                type="button"
                pending={remove.isPending}
                onClick={() => {
                  if (!remove.isPending) remove.mutate(pendingDelete.id);
                }}
              >
                {remove.isPending
                  ? t("common.deleting", { defaultValue: "Deleting…" })
                  : t("common.delete", { defaultValue: "Delete" })}
              </Button>
            </>
          }
        />
      ) : null}
    </div>
  );
}
