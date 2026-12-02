"use client";
import { useState, useRef, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import { motion } from "framer-motion";
import {
  Mic, Square, Play, Pause, Trash2, Upload,
  Clock, Volume2, Loader2, AlertCircle, CheckCircle,
  Calendar, Users, Search, User, X, ArrowLeft, FileAudio,
  Shield, Lock
} from "lucide-react";
import { api } from '@/utils/api';
import { convertToMp3 } from '@/utils/convertToMp3';
import { toast } from '@/components/ui/Toast';
import { useAuth } from '@/contexts/AuthContext';
import Link from "next/link";
import { useLanguage } from '@/contexts/LanguageContext';

const containerVariants = {
  hidden: {},
  show: { transition: { staggerChildren: 0.08 } }
};
const itemVariants = {
  hidden: { opacity: 0, y: 24 },
  show: { opacity: 1, y: 0, transition: { duration: 0.45, ease: 'easeOut' } }
};

// A voice will can be up to 5 minutes long (the phone line records wills for at most 5 minutes too)
const MAX_WILL_SECONDS = 300;

// 'YYYY-MM-DD' in the browser's own time zone (what <input type="date"> uses)
const dateInputValue = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addMonths = (d, n) => { const x = new Date(d); x.setMonth(x.getMonth() + n); return x; };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

export default function CreateVoiceWill() {
  const router = useRouter();
  const { user, hasLegacyVault, loading: authLoading } = useAuth();
  const { t, locale } = useLanguage();
  // A release date must leave room for the three reminders
  const minAutoDate = dateInputValue(addDays(new Date(), 4));

  // Recording state
  const [recording, setRecording] = useState(false);
  const [audioBlob, setAudioBlob] = useState(null);
  const [audioUrl, setAudioUrl] = useState(null);
  const [recordingTime, setRecordingTime] = useState(0);
  const [recordingDuration, setRecordingDuration] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [saveStage, setSaveStage] = useState('');
  const [error, setError] = useState(null);
  const [success, setSuccess] = useState(false);

  // Form state
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [releaseCondition, setReleaseCondition] = useState('manual');
  const [releaseDate, setReleaseDate] = useState('');
  const [selectedBeneficiaries, setSelectedBeneficiaries] = useState([]);
  // Automatic release (only when switched on for this account): a release date, filled in as
  // 6 months away, and an optional trusted contact. Otherwise the old Manual / Date / Event choice.
  const [autoRelease, setAutoRelease] = useState(null); // null = still checking
  const [autoDate, setAutoDate] = useState(() => dateInputValue(addMonths(new Date(), 6)));
  const [trustedName, setTrustedName] = useState('');
  const [trustedPhone, setTrustedPhone] = useState('');
  const [trustedEmail, setTrustedEmail] = useState('');
  // The owner confirms beneficiaries expect messages from them (needed for texts to non-customers)
  const [recipientConsent, setRecipientConsent] = useState(false);
  const [disclaimerAccepted, setDisclaimerAccepted] = useState(false); // "not a legal will" (required)
  const needsConsent = selectedBeneficiaries.length > 0 || (autoRelease && trustedPhone.trim() !== '');

  // Contacts / beneficiaries
  const [contacts, setContacts] = useState([]);
  const [loadingContacts, setLoadingContacts] = useState(false);
  const [contactSearch, setContactSearch] = useState('');

  // File upload alternative
  const [fileUpload, setFileUpload] = useState(null);

  // Voice will limit (counts the app and the phone line)
  const [capacity, setCapacity] = useState(null);

  // Refs
  const mediaRecorderRef = useRef(null);
  const chunksRef = useRef([]);
  const audioRef = useRef(null);
  const timerRef = useRef(null);
  const fileInputRef = useRef(null);
  const canvasRef = useRef(null);
  const animationFrameRef = useRef(null);
  const audioContextRef = useRef(null);
  const analyserRef = useRef(null);
  const mimeTypeRef = useRef('audio/webm');

  // ─── Waveform ────────────────────────────────────────────────────────────────

  const drawIdleWaveform = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const bars = 32;
    const bw = (canvas.width / bars) * 0.65;
    for (let i = 0; i < bars; i++) {
      const h = Math.sin(i * 0.4) * 4 + 5;
      ctx.fillStyle = 'rgba(147, 51, 234, 0.2)';
      ctx.beginPath();
      if (ctx.roundRect) {
        ctx.roundRect(i * (canvas.width / bars), canvas.height - h, bw, h, 2);
      } else {
        ctx.rect(i * (canvas.width / bars), canvas.height - h, bw, h);
      }
      ctx.fill();
    }
  }, []);

  const drawWaveform = useCallback(() => {
    const canvas = canvasRef.current;
    const analyser = analyserRef.current;
    if (!canvas || !analyser) return;

    const ctx = canvas.getContext('2d');
    const bufferLength = analyser.frequencyBinCount;
    const dataArray = new Uint8Array(bufferLength);

    const draw = () => {
      animationFrameRef.current = requestAnimationFrame(draw);
      analyser.getByteFrequencyData(dataArray);
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      const barWidth = (canvas.width / bufferLength) * 0.78;
      const gap = (canvas.width / bufferLength) * 0.22;
      let x = 0;

      for (let i = 0; i < bufferLength; i++) {
        const barHeight = Math.max(4, (dataArray[i] / 255) * canvas.height);
        const gradient = ctx.createLinearGradient(0, canvas.height, 0, canvas.height - barHeight);
        gradient.addColorStop(0, 'rgba(147, 51, 234, 0.95)');
        gradient.addColorStop(1, 'rgba(79, 70, 229, 0.85)');
        ctx.fillStyle = gradient;
        ctx.beginPath();
        if (ctx.roundRect) {
          ctx.roundRect(x, canvas.height - barHeight, barWidth, barHeight, 3);
        } else {
          ctx.rect(x, canvas.height - barHeight, barWidth, barHeight);
        }
        ctx.fill();
        x += barWidth + gap;
      }
    };
    draw();
  }, []);

  useEffect(() => {
    if (!recording) {
      const timer = setTimeout(drawIdleWaveform, 50);
      return () => clearTimeout(timer);
    }
  }, [recording, drawIdleWaveform]);

  // ─── Recording Controls ──────────────────────────────────────────────────────

  const startRecording = async () => {
    try {
      setError(null);
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });

      const mimeType =
        MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' :
        MediaRecorder.isTypeSupported('audio/mp4')              ? 'audio/mp4'              :
        MediaRecorder.isTypeSupported('audio/ogg;codecs=opus')  ? 'audio/ogg;codecs=opus'  :
        '';
      mimeTypeRef.current = mimeType || 'audio/webm';
      mediaRecorderRef.current = new MediaRecorder(stream, mimeType ? { mimeType } : {});
      chunksRef.current = [];

      mediaRecorderRef.current.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };

      mediaRecorderRef.current.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: mimeTypeRef.current });
        const url = URL.createObjectURL(blob);
        setAudioBlob(blob);
        setAudioUrl(url);
        stream.getTracks().forEach(track => track.stop());
      };

      mediaRecorderRef.current.start();
      setRecording(true);
      setRecordingTime(0);
      timerRef.current = setInterval(() => setRecordingTime(prev => prev + 1), 1000);

      const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 64;
      audioCtx.createMediaStreamSource(stream).connect(analyser);
      audioContextRef.current = audioCtx;
      analyserRef.current = analyser;
      drawWaveform();
    } catch (err) {
      setError(t('rec.micError'));
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current && recording) {
      mediaRecorderRef.current.stop();
      setRecording(false);
      clearInterval(timerRef.current);
      setRecordingDuration(recordingTime);
      cancelAnimationFrame(animationFrameRef.current);
      audioContextRef.current?.close();
      audioContextRef.current = null;
      analyserRef.current = null;
    }
  };

  // Stop by itself at the 5-minute limit
  useEffect(() => {
    if (recording && recordingTime >= MAX_WILL_SECONDS) stopRecording();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording, recordingTime]);

  const togglePlayback = () => {
    if (!audioRef.current) return;
    if (isPlaying) {
      audioRef.current.pause();
      setIsPlaying(false);
    } else {
      audioRef.current.play()
        .then(() => setIsPlaying(true))
        .catch(() => setError(t('rec.playError')));
    }
  };

  const resetRecording = () => {
    if (recording) stopRecording();
    setAudioBlob(null);
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    setAudioUrl(null);
    setRecordingTime(0);
    setRecordingDuration(0);
    setIsPlaying(false);
    setFileUpload(null);
    if (audioRef.current) { audioRef.current.pause(); audioRef.current.currentTime = 0; }
  };

  // ─── File Upload ─────────────────────────────────────────────────────────────

  const handleFileUpload = (e) => {
    const file = e.target.files[0];
    if (!file) return;
    if (!file.type.startsWith('audio/')) { setError(t('rec.selectAudioFile')); return; }
    if (file.size > 100 * 1024 * 1024) { setError(t('rec.fileTooLarge')); return; }
    setFileUpload(file);
    if (audioUrl) URL.revokeObjectURL(audioUrl);
    const url = URL.createObjectURL(file);
    setAudioUrl(url);
    const audio = new Audio(url);
    audio.onloadedmetadata = () => {
      if (audio.duration > MAX_WILL_SECONDS + 1) {
        setError(t('willc.tooLong'));
        setFileUpload(null);
        URL.revokeObjectURL(url);
        setAudioUrl(null);
        setRecordingDuration(0);
        return;
      }
      setRecordingDuration(audio.duration);
    };
    setAudioBlob(null);
  };

  // ─── Beneficiary helpers ──────────────────────────────────────────────────────

  const toggleBeneficiary = (contactId) => {
    setSelectedBeneficiaries(prev =>
      prev.includes(contactId) ? prev.filter(id => id !== contactId) : [...prev, contactId]
    );
  };

  // ─── Submit ───────────────────────────────────────────────────────────────────

  const handleSubmit = async () => {
    if (!audioBlob && !fileUpload) { setError(t('rec.needAudio')); return; }
    if (!title.trim()) { setError(t('willc.needTitle')); return; }
    if (autoRelease) {
      if (!autoDate || autoDate < minAutoDate) { setError(t('willAuto.dateTooSoon')); return; }
      if (trustedPhone.trim() && trustedPhone.replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '').length !== 10) { setError(t('willAuto.trustedPhoneInvalid')); return; }
      if (trustedEmail.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trustedEmail.trim())) { setError(t('willAuto.trustedEmailInvalid')); return; }
    } else if (releaseCondition === 'date' && !releaseDate) { setError(t('willc.needDate')); return; }
    if (needsConsent && !recipientConsent) { setError(t('consent.recipientNeeded')); return; }
    if (!disclaimerAccepted) { setError(t('willDisclaimer.needed')); return; }

    try {
      setUploading(true);
      setError(null);

      // The phone line plays MP3, so every will is saved as MP3. If the conversion fails the
      // original recording is still saved, under a file name that matches its real format.
      let fileToUpload = fileUpload || audioBlob;
      let fileType = fileUpload ? fileUpload.type : mimeTypeRef.current;
      const originalExtension = fileType.includes('mp4') ? 'm4a' : fileType.includes('ogg') ? 'ogg' : 'webm';
      let fileName = fileUpload ? fileUpload.name : `will_${Date.now()}.${originalExtension}`;

      if (fileType !== 'audio/mpeg' && fileType !== 'audio/mp3') {
        setSaveStage(t('rec.stageConverting'));
        const mp3Blob = await convertToMp3(fileToUpload);
        if (mp3Blob) {
          fileToUpload = mp3Blob;
          fileType = 'audio/mpeg';
          fileName = `will_${Date.now()}.mp3`;
        }
      }

      setSaveStage(t('rec.stageUploading'));
      const uploadResponse = await api.getVaultUploadUrl(fileName, fileType, true);
      if (!uploadResponse.success) throw new Error(uploadResponse.error || t('prof.uploadUrlError'));
      const { uploadUrl, key, bucket } = uploadResponse.data;

      const uploadResult = await fetch(uploadUrl, {
        method: 'PUT',
        body: fileToUpload,
        headers: { 'Content-Type': fileType }
      });
      if (!uploadResult.ok) throw new Error(t('rec.uploadError'));

      setSaveStage(t('willc.stageSaving'));
      const willData = {
        title: title.trim(),
        description: description.trim(),
        s3Key: key,
        s3Bucket: bucket,
        fileSize: fileToUpload.size,
        duration: Math.round(recordingDuration),
        ...(autoRelease ? {
          releaseCondition: 'date',
          releaseDate: new Date(`${autoDate}T12:00:00`).toISOString(), // noon, the owner's time
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          ...(trustedPhone.trim() && { trustedName: trustedName.trim(), trustedPhone: trustedPhone.trim(), trustedEmail: trustedEmail.trim() }),
        } : {
          releaseCondition,
          ...(releaseCondition === 'date' && releaseDate && { releaseDate }),
        }),
        ...(selectedBeneficiaries.length > 0 && { beneficiaries: selectedBeneficiaries }),
      };

      const createResponse = await api.createVoiceWill(willData);
      if (!createResponse.success) throw new Error(createResponse.error || t('willc.saveError'));

      setSaveStage(t('rec.stageSaved'));
      setSuccess(true);
      toast.success(t('willc.success'), t('willc.savedTitle'));
      setTimeout(() => router.push('/usersDashboard/vault'), 1800);
    } catch (err) {
      setError(err.message || t('willc.saveErrorRetry'));
    } finally {
      setUploading(false);
      setSaveStage('');
    }
  };

  // ─── Utilities ───────────────────────────────────────────────────────────────

  const formatTime = (seconds) => {
    const s = Math.floor(seconds);
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };

  // ─── Effects ─────────────────────────────────────────────────────────────────

  useEffect(() => {
    setLoadingContacts(true);
    api.getContacts({ page: 1, limit: 100 })
      .then(res => { if (res?.success) setContacts(res.data.contacts || []); })
      .catch(() => {})
      .finally(() => setLoadingContacts(false));
  }, []);

  // If this check fails the page still works: the server refuses a will over the limit when saving
  const isPremium = !authLoading && hasLegacyVault();
  useEffect(() => {
    if (!isPremium) return;
    api.getWillCapacity()
      .then(res => { if (res?.success) setCapacity(res.data); })
      .catch(() => {});
    api.getWillReleaseStatus()
      .then(res => setAutoRelease(!!res?.data?.automatic))
      .catch(() => setAutoRelease(false));
  }, [isPremium]);

  useEffect(() => {
    return () => {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
      if (timerRef.current) clearInterval(timerRef.current);
      cancelAnimationFrame(animationFrameRef.current);
      audioContextRef.current?.close();
    };
  }, [audioUrl]);

  // ─── Derived ─────────────────────────────────────────────────────────────────

  const hasAudio = !!(audioBlob || fileUpload);
  const btnState = recording ? 'recording' : hasAudio ? (isPlaying ? 'playing' : 'paused') : 'idle';

  const filteredContacts = contacts.filter(c => {
    const q = contactSearch.toLowerCase();
    return c.name.toLowerCase().includes(q) || (c.phone && c.phone.includes(q));
  });

  // ─── Access guard ────────────────────────────────────────────────────────────
  // Placed after every hook: returning before them changed the hook count between renders and crashed the page.

  if (!authLoading && !hasLegacyVault()) {
    return (
      <div className="max-w-2xl mx-auto py-20 text-center">
        <div className="p-5 rounded-full bg-purple-100 dark:bg-purple-900/30 w-20 h-20 flex items-center justify-center mx-auto mb-6">
          <Lock className="w-10 h-10 text-purple-500" />
        </div>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-white mb-3">{t('willc.premiumTitle')}</h2>
        <p className="text-gray-500 dark:text-gray-400 mb-8 max-w-md mx-auto">
          {t('willc.premiumDesc')}
        </p>
        <div className="flex gap-4 justify-center">
          <Link href="/usersDashboard/vault" className="px-5 py-2.5 border border-gray-300 dark:border-gray-600 rounded-xl text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors text-sm font-medium">
            {t('willc.goBack')}
          </Link>
          <Link href="/usersDashboard/billing" className="px-5 py-2.5 bg-purple-600 hover:bg-purple-700 text-white rounded-xl transition-colors text-sm font-semibold shadow-lg shadow-purple-600/25">
            {t('dash.upgradePlan')}
          </Link>
        </div>
      </div>
    );
  }

  // All voice wills used: say so before anyone spends time recording
  if (capacity && !capacity.canCreate) {
    return (
      <div className="max-w-2xl mx-auto py-20 text-center">
        <div className="p-5 rounded-full bg-purple-100 dark:bg-purple-900/30 w-20 h-20 flex items-center justify-center mx-auto mb-6">
          <Shield className="w-10 h-10 text-purple-500" />
        </div>
        <h2 className="text-2xl font-bold text-gray-900 dark:text-white mb-3">{t('willc.limitTitle')}</h2>
        <p className="text-gray-500 dark:text-gray-400 mb-8 max-w-md mx-auto">
          {t('willc.limitDesc', { max: capacity.max })}
        </p>
        <Link href="/usersDashboard/vault" className="inline-block px-5 py-2.5 bg-purple-600 hover:bg-purple-700 text-white rounded-xl transition-colors text-sm font-semibold shadow-lg shadow-purple-600/25">
          {t('willc.backToWills')}
        </Link>
      </div>
    );
  }

  // ─── JSX ─────────────────────────────────────────────────────────────────────

  return (
    <div className="max-w-6xl mx-auto">

      {/* Header */}
      <motion.div
        initial={{ opacity: 0, y: -16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
        className="mb-8"
      >
        <div className="flex items-center gap-3 mb-1">
          <Link
            href="/usersDashboard/vault"
            className="p-2 rounded-xl hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
            title={t('willc.backToWills')}
          >
            <ArrowLeft className="w-5 h-5 text-gray-500 dark:text-gray-400" />
          </Link>
          <div className="p-2.5 rounded-xl bg-gradient-to-br from-purple-700 to-indigo-600 shadow-lg shadow-purple-700/20">
            <FileAudio className="w-6 h-6 text-white" />
          </div>
          <h1 className="text-3xl font-bold gradient-text">{t('vault.createWill')}</h1>
        </div>
        <p className="text-gray-500 dark:text-gray-400 ml-24 text-sm">
          {t('willc.subtitle')}
        </p>
      </motion.div>

      {/* Alerts */}
      {success && (
        <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }}
          className="mb-6 p-4 bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 rounded-2xl flex items-start gap-3">
          <CheckCircle className="w-5 h-5 text-green-500 flex-shrink-0 mt-0.5" />
          <div>
            <p className="font-medium text-green-800 dark:text-green-300">{t('willc.savedBanner')}</p>
            <p className="text-sm text-green-600 dark:text-green-400 mt-0.5">{t('willc.redirecting')}</p>
          </div>
        </motion.div>
      )}
      {error && (
        <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }}
          className="mb-6 p-4 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-2xl flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-red-500 flex-shrink-0 mt-0.5" />
          <div className="flex-1">
            <p className="font-medium text-red-800 dark:text-red-300">{t('common.error')}</p>
            <p className="text-sm text-red-600 dark:text-red-400 mt-0.5">{error}</p>
          </div>
          <button onClick={() => setError(null)} className="text-red-400 hover:text-red-600">
            <X className="w-4 h-4" />
          </button>
        </motion.div>
      )}

      {/* Two-column grid */}
      <motion.div
        variants={containerVariants}
        initial="hidden"
        animate="show"
        className="grid grid-cols-1 lg:grid-cols-[1fr_1.15fr] gap-6"
      >

        {/* ── LEFT: Recording Studio ── */}
        <motion.div variants={itemVariants}>
          <div className="glass-premium rounded-3xl p-8 flex flex-col items-center gap-6 h-full">

            {/* Studio header */}
            <div className="w-full flex items-center justify-between">
              <span className="text-sm font-semibold text-gray-700 dark:text-gray-300 uppercase tracking-widest">
                {t('rec.studio')}
              </span>
              {recording && (
                <div className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-purple-500 animate-pulse" />
                  <span className="text-xs font-medium text-purple-500 uppercase tracking-widest">{t('rec.live')}</span>
                </div>
              )}
            </div>

            {/* Large circular button */}
            <div className="relative flex items-center justify-center my-2">
              {recording && (
                <span className="absolute w-52 h-52 rounded-full border-4 border-purple-500/30 animate-ping" />
              )}
              <motion.button
                initial={{ scale: 0.8, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={{ type: 'spring', stiffness: 200, damping: 18 }}
                whileTap={{ scale: 0.95 }}
                onClick={() => {
                  if (btnState === 'idle') startRecording();
                  else if (btnState === 'recording') stopRecording();
                  else togglePlayback();
                }}
                disabled={uploading}
                className={`relative w-44 h-44 rounded-full flex items-center justify-center shadow-2xl transition-all duration-300 focus:outline-none focus:ring-4 focus:ring-offset-2
                  ${btnState === 'recording'
                    ? 'bg-gradient-to-br from-red-600 to-red-500 focus:ring-red-400 shadow-red-500/40'
                    : 'bg-gradient-to-br from-purple-700 to-indigo-600 focus:ring-purple-400 shadow-purple-700/40'
                  }`}
              >
                {btnState === 'recording' && <Square className="w-16 h-16 text-white" />}
                {btnState === 'idle'      && <Mic    className="w-16 h-16 text-white" />}
                {btnState === 'paused'   && <Play   className="w-16 h-16 text-white ml-2" />}
                {btnState === 'playing'  && <Pause  className="w-16 h-16 text-white" />}
              </motion.button>
            </div>

            {/* Waveform canvas */}
            <div className="w-full rounded-2xl overflow-hidden bg-gray-900/5 dark:bg-black/20 px-3 py-2">
              <canvas ref={canvasRef} width={320} height={72} className="w-full h-[72px]" />
            </div>

            {/* Timer */}
            <div className="text-center">
              <div className={`text-5xl font-black font-mono tracking-tight tabular-nums transition-colors ${
                recording ? 'text-purple-500' : 'text-purple-700 dark:text-purple-400'
              }`}>
                {formatTime(recording ? recordingTime : recordingDuration)}
              </div>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-1 uppercase tracking-[0.2em]">
                {recording ? t('rec.stateRecording') : hasAudio ? t('rec.stateDuration') : t('rec.stateReady')}
              </p>
              <p className={`text-xs mt-1 ${recording && recordingTime >= MAX_WILL_SECONDS - 30 ? 'text-amber-600 dark:text-amber-400 font-medium' : 'text-gray-400'}`}>
                {t('willc.maxLength', { max: formatTime(MAX_WILL_SECONDS) })}
              </p>
            </div>

            {/* Control buttons */}
            <div className="flex flex-wrap items-center justify-center gap-3 w-full">
              {!recording && !hasAudio && (
                <button
                  onClick={startRecording}
                  className="flex items-center gap-2 px-6 py-3 bg-purple-700 hover:bg-purple-800 text-white rounded-xl font-semibold shadow-lg shadow-purple-700/25 transition-all"
                >
                  <Mic className="w-5 h-5" /> {t('rec.start')}
                </button>
              )}
              {recording && (
                <button
                  onClick={stopRecording}
                  className="flex items-center gap-2 px-6 py-3 bg-red-600 hover:bg-red-700 text-white rounded-xl font-semibold shadow-lg shadow-red-600/25 transition-all"
                >
                  <Square className="w-5 h-5" /> {t('common.stop')}
                </button>
              )}
              {hasAudio && !recording && (
                <>
                  <button
                    onClick={togglePlayback}
                    className="flex items-center gap-2 px-5 py-3 bg-purple-700 hover:bg-purple-800 text-white rounded-xl font-semibold shadow-lg shadow-purple-700/25 transition-all"
                  >
                    {isPlaying ? <><Pause className="w-5 h-5" /> {t('common.pause')}</> : <><Play className="w-5 h-5" /> {t('common.play')}</>}
                  </button>
                  <button
                    onClick={resetRecording}
                    className="flex items-center gap-2 px-5 py-3 border-2 border-red-400 text-red-600 dark:text-red-400 rounded-xl font-semibold hover:bg-red-50 dark:hover:bg-red-900/20 transition-all"
                  >
                    <Trash2 className="w-5 h-5" /> {t('voice.discardRecording')}
                  </button>
                </>
              )}
            </div>

            <audio
              ref={audioRef}
              src={audioUrl || undefined}
              onEnded={() => setIsPlaying(false)}
              onPause={() => setIsPlaying(false)}
              className="hidden"
            />

            {/* File upload zone */}
            <div className="w-full mt-auto">
              <div
                className="border-2 border-dashed border-gray-300 dark:border-gray-600 rounded-2xl p-5 text-center hover:border-purple-500 transition-colors cursor-pointer"
                onClick={() => !recording && fileInputRef.current?.click()}
              >
                {fileUpload ? (
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <Volume2 className="w-5 h-5 text-purple-500 flex-shrink-0" />
                      <span className="text-sm font-medium text-gray-800 dark:text-white truncate">{fileUpload.name}</span>
                      <span className="text-xs text-gray-500 flex-shrink-0">{(fileUpload.size / (1024 * 1024)).toFixed(1)} MB</span>
                    </div>
                    <button
                      onClick={(e) => { e.stopPropagation(); setFileUpload(null); if (audioUrl) URL.revokeObjectURL(audioUrl); setAudioUrl(null); setAudioBlob(null); }}
                      className="p-1.5 hover:bg-gray-200 dark:hover:bg-gray-700 rounded-lg flex-shrink-0"
                    >
                      <X className="w-4 h-4 text-gray-500" />
                    </button>
                  </div>
                ) : (
                  <div className="flex flex-col items-center gap-1">
                    <Upload className="w-7 h-7 text-gray-400" />
                    <p className="text-sm text-gray-500 dark:text-gray-400">
                      <span className="text-purple-600 dark:text-purple-400 font-medium">{t('rec.uploadAudio')}</span> {t('rec.orDragDrop')}
                    </p>
                    <p className="text-xs text-gray-400">{t('rec.fileTypes')}</p>
                  </div>
                )}
              </div>
              <input ref={fileInputRef} type="file" accept="audio/*" onChange={handleFileUpload} className="hidden" />
            </div>

          </div>
        </motion.div>

        {/* ── RIGHT: Will Details ── */}
        <div className="space-y-5">

          {/* Card 1: Will Details */}
          <motion.div variants={itemVariants}>
            <div className="glass-premium rounded-2xl p-6">
              <div className="flex items-center gap-3 mb-5">
                <div className="p-2 rounded-lg bg-purple-100 dark:bg-purple-900/30">
                  <FileAudio className="w-5 h-5 text-purple-600 dark:text-purple-400" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-gray-800 dark:text-white">{t('willc.details')}</h2>
                  <p className="text-xs text-gray-500 dark:text-gray-400">{t('willc.detailsHint')}</p>
                </div>
              </div>

              <div className="space-y-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                    {t('voice.titleLabel')} <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    className="w-full px-4 py-3 rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-purple-500 text-gray-800 dark:text-white"
                    placeholder={t('willc.titlePlaceholder')}
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">{t('rec.description')}</label>
                  <textarea
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    rows={3}
                    className="w-full px-4 py-3 rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-purple-500 text-gray-800 dark:text-white resize-none"
                    placeholder={t('willc.descriptionPlaceholder')}
                  />
                </div>
              </div>
            </div>
          </motion.div>

          {/* Card 2: Release Conditions */}
          <motion.div variants={itemVariants}>
            <div className="glass-premium rounded-2xl p-6">
              <div className="flex items-center gap-3 mb-5">
                <div className="p-2 rounded-lg bg-indigo-100 dark:bg-indigo-900/30">
                  <Shield className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-gray-800 dark:text-white">{t('willc.conditions')}</h2>
                  <p className="text-xs text-gray-500 dark:text-gray-400">{t('willc.conditionsHint')}</p>
                </div>
              </div>

              {autoRelease ? (
                <div className="space-y-5">
                  <div>
                    <label htmlFor="autoDate" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                      {t('willAuto.dateLabel')} <span className="text-red-500">*</span>
                    </label>
                    <div className="relative">
                      <Calendar className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
                      <input
                        id="autoDate"
                        type="date"
                        value={autoDate}
                        min={minAutoDate}
                        onChange={(e) => setAutoDate(e.target.value)}
                        className="w-full pl-10 pr-4 py-3 rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-purple-500 text-gray-800 dark:text-white"
                      />
                    </div>
                    <p className="mt-1.5 text-xs text-gray-500 dark:text-gray-400">{t('willAuto.dateHint')}</p>
                  </div>

                  <div className="p-3 rounded-xl bg-indigo-50 dark:bg-indigo-900/20 border border-indigo-200 dark:border-indigo-800 text-sm text-indigo-800 dark:text-indigo-200">
                    {t('willAuto.howItWorks')}
                  </div>

                  <div>
                    <p className="text-sm font-medium text-gray-700 dark:text-gray-300">{t('willAuto.trustedTitle')}</p>
                    <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">{t('willAuto.trustedHint')}</p>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <input type="text" value={trustedName} onChange={(e) => setTrustedName(e.target.value)} maxLength={255}
                        placeholder={t('willAuto.trustedName')} aria-label={t('willAuto.trustedName')}
                        className="w-full px-4 py-3 rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-purple-500 text-gray-800 dark:text-white" />
                      <input type="tel" value={trustedPhone} onChange={(e) => setTrustedPhone(e.target.value)} maxLength={20}
                        placeholder={t('willAuto.trustedPhone')} aria-label={t('willAuto.trustedPhone')}
                        className="w-full px-4 py-3 rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-purple-500 text-gray-800 dark:text-white" />
                      <input type="email" value={trustedEmail} onChange={(e) => setTrustedEmail(e.target.value)} maxLength={255}
                        placeholder={t('willAuto.trustedEmail')} aria-label={t('willAuto.trustedEmail')}
                        className="w-full px-4 py-3 rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-purple-500 text-gray-800 dark:text-white" />
                    </div>
                  </div>
                </div>
              ) : (
              <div className="space-y-4">
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                    {t('vault.releaseCondition')} <span className="text-red-500">*</span>
                  </label>
                  <select
                    value={releaseCondition}
                    onChange={(e) => { setReleaseCondition(e.target.value); setReleaseDate(''); }}
                    className="w-full px-4 py-3 rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-purple-500 text-gray-800 dark:text-white"
                  >
                    <option value="manual">{t('willc.optManual')}</option>
                    <option value="date">{t('willc.optDate')}</option>
                    <option value="event">{t('willc.optEvent')}</option>
                  </select>
                </div>

                {releaseCondition === 'date' && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.2 }}
                  >
                    <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                      {t('vault.releaseDate')} <span className="text-red-500">*</span>
                    </label>
                    <div className="relative">
                      <Calendar className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
                      <input
                        type="datetime-local"
                        value={releaseDate}
                        onChange={(e) => setReleaseDate(e.target.value)}
                        min={new Date().toISOString().slice(0, 16)}
                        className="w-full pl-10 pr-4 py-3 rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-purple-500 text-gray-800 dark:text-white"
                      />
                    </div>
                  </motion.div>
                )}

                {releaseCondition === 'event' && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.2 }}
                    className="p-3 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-xl"
                  >
                    <p className="text-sm text-amber-700 dark:text-amber-400">
                      {t('willc.eventNote')}
                    </p>
                  </motion.div>
                )}
              </div>
              )}
            </div>
          </motion.div>

          {/* Card 3: Beneficiaries */}
          <motion.div variants={itemVariants}>
            <div className="glass-premium rounded-2xl p-6">
              <div className="flex items-center gap-3 mb-5">
                <div className="p-2 rounded-lg bg-blue-100 dark:bg-blue-900/30">
                  <Users className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-gray-800 dark:text-white">{t('contacts.beneficiaries')}</h2>
                  <p className="text-xs text-gray-500 dark:text-gray-400">{t('willc.beneficiariesHint')}</p>
                </div>
              </div>

              {/* Selected beneficiaries */}
              {selectedBeneficiaries.length > 0 && (
                <div className="flex flex-wrap gap-2 mb-4">
                  {selectedBeneficiaries.map(id => {
                    const c = contacts.find(x => x.id === id);
                    if (!c) return null;
                    return (
                      <span key={id} className="inline-flex items-center gap-1.5 px-3 py-1 bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300 rounded-full text-sm">
                        <span className="w-5 h-5 rounded-full bg-purple-600 text-white flex items-center justify-center text-xs font-bold flex-shrink-0">
                          {c.name[0]?.toUpperCase()}
                        </span>
                        {c.name}
                        <button onClick={() => toggleBeneficiary(id)} className="ml-0.5 hover:text-purple-900 dark:hover:text-purple-100">×</button>
                      </span>
                    );
                  })}
                </div>
              )}

              {/* Search */}
              <div className="relative mb-3">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                <input
                  type="search"
                  placeholder={t('contacts.searchPlaceholder')}
                  value={contactSearch}
                  onChange={(e) => setContactSearch(e.target.value)}
                  className="w-full pl-9 pr-4 py-2.5 rounded-xl border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-purple-500 text-gray-800 dark:text-white text-sm"
                />
              </div>

              <div className="max-h-44 overflow-y-auto space-y-1">
                {loadingContacts ? (
                  <div className="flex items-center justify-center py-5 gap-2 text-gray-500">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span className="text-sm">{t('rec.loadingContacts')}</span>
                  </div>
                ) : filteredContacts.length === 0 ? (
                  <div className="text-center py-5">
                    <User className="w-8 h-8 text-gray-300 dark:text-gray-600 mx-auto mb-1" />
                    <p className="text-sm text-gray-500 dark:text-gray-400">
                      {contactSearch ? t('rec.noContactsMatch') : t('rec.noContactsYet')}
                    </p>
                  </div>
                ) : filteredContacts.map(contact => {
                  const isSelected = selectedBeneficiaries.includes(contact.id);
                  return (
                    <button
                      key={contact.id}
                      onClick={() => toggleBeneficiary(contact.id)}
                      className={`w-full flex items-center gap-3 p-2.5 rounded-lg transition-colors text-left ${
                        isSelected
                          ? 'bg-purple-50 dark:bg-purple-900/20 border border-purple-200 dark:border-purple-800'
                          : 'hover:bg-gray-100 dark:hover:bg-gray-800'
                      }`}
                    >
                      <div className={`w-8 h-8 rounded-full flex items-center justify-center font-medium text-sm flex-shrink-0 ${
                        isSelected
                          ? 'bg-purple-600 text-white'
                          : 'bg-gray-200 dark:bg-gray-700 text-gray-600 dark:text-gray-300'
                      }`}>
                        {contact.name[0]?.toUpperCase()}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm font-medium text-gray-800 dark:text-white truncate">{contact.name}</p>
                        {contact.phone && (
                          <p className="text-xs text-gray-500 dark:text-gray-400">{contact.phone}</p>
                        )}
                      </div>
                      {isSelected && <CheckCircle className="w-4 h-4 text-purple-600 dark:text-purple-400 flex-shrink-0" />}
                    </button>
                  );
                })}
              </div>
            </div>
          </motion.div>

          {/* Card 4: Save */}
          <motion.div variants={itemVariants}>
            <div className="glass-premium rounded-2xl p-6">
              {/* Summary */}
              <div className="space-y-2 mb-5 text-sm">
                <div className="flex items-center justify-between text-gray-600 dark:text-gray-400">
                  <span>{t('willc.audio')}</span>
                  <span className={hasAudio ? 'text-green-600 dark:text-green-400 font-medium' : 'text-gray-400'}>
                    {hasAudio ? (fileUpload ? fileUpload.name : t('willc.recorded', { duration: formatTime(recordingDuration) })) : t('willc.notRecorded')}
                  </span>
                </div>
                <div className="flex items-center justify-between text-gray-600 dark:text-gray-400">
                  <span>{t('willc.release')}</span>
                  <span className="font-medium text-gray-800 dark:text-white capitalize">
                    {autoRelease
                      ? (autoDate ? new Date(`${autoDate}T12:00:00`).toLocaleDateString(locale) : '—')
                      : releaseCondition === 'date' && releaseDate
                        ? new Date(releaseDate).toLocaleDateString(locale)
                        : t(`vault.cond.${releaseCondition}`)}
                  </span>
                </div>
                {selectedBeneficiaries.length > 0 && (
                  <div className="flex items-center justify-between text-gray-600 dark:text-gray-400">
                    <span>{t('contacts.beneficiaries')}</span>
                    <span className="font-medium text-gray-800 dark:text-white">{t('willc.selectedCount', { count: selectedBeneficiaries.length })}</span>
                  </div>
                )}
              </div>

              <div className="mb-4 rounded-xl border border-amber-200 dark:border-amber-800/60 bg-amber-50 dark:bg-amber-900/20 p-4">
                <p className="text-sm font-semibold text-amber-900 dark:text-amber-200 mb-1.5">{t('willDisclaimer.title')}</p>
                <div className="space-y-1.5 text-xs leading-relaxed text-amber-900/80 dark:text-amber-100/80">
                  <p>{t('willDisclaimer.p1')}</p>
                  <p>{t('willDisclaimer.p2')}</p>
                  <p>{t('willDisclaimer.p3')}</p>
                </div>
              </div>
              <label htmlFor="willDisclaimer" className="flex items-start gap-3 mb-4 cursor-pointer">
                <input
                  id="willDisclaimer"
                  type="checkbox"
                  checked={disclaimerAccepted}
                  onChange={(e) => setDisclaimerAccepted(e.target.checked)}
                  className="mt-1 h-5 w-5 rounded border-gray-300 text-purple-700 focus:ring-purple-500"
                />
                <span className="text-sm text-gray-700 dark:text-gray-300">{t('willDisclaimer.checkbox')}</span>
              </label>

              {needsConsent && (
                <label htmlFor="recipientConsent" className="flex items-start gap-3 mb-4 cursor-pointer">
                  <input
                    id="recipientConsent"
                    type="checkbox"
                    checked={recipientConsent}
                    onChange={(e) => setRecipientConsent(e.target.checked)}
                    className="mt-1 h-5 w-5 rounded border-gray-300 text-purple-700 focus:ring-purple-500"
                  />
                  <span className="text-sm text-gray-700 dark:text-gray-300">{t('consent.recipientWill')}</span>
                </label>
              )}

              <button
                onClick={handleSubmit}
                disabled={uploading || !hasAudio || !title.trim() || !disclaimerAccepted || (needsConsent && !recipientConsent)}
                className="w-full flex items-center justify-center gap-2 px-6 py-4 bg-gradient-to-r from-purple-700 to-indigo-600 text-white rounded-xl font-bold text-base shadow-lg shadow-purple-700/25 hover:shadow-purple-700/40 transition-all disabled:opacity-50 disabled:cursor-not-allowed disabled:shadow-none"
              >
                {uploading ? (
                  <><Loader2 className="w-4 h-4 animate-spin" /><span>{saveStage || t('common.saving')}</span></>
                ) : (
                  <><Shield className="w-5 h-5" /><span>{t('willc.save')}</span></>
                )}
              </button>

              {saveStage && (
                <p className="text-sm text-center text-purple-600 dark:text-purple-400 mt-2 animate-pulse">{saveStage}</p>
              )}

              <p className="text-xs text-center text-gray-500 dark:text-gray-400 mt-3">
                {hasAudio && title.trim()
                  ? t('willc.ready')
                  : !hasAudio ? t('rec.recordToContinue') : t('willc.enterTitle')}
              </p>
            </div>
          </motion.div>

        </div>{/* end right column */}
      </motion.div>
    </div>
  );
}
