"use client";

import { useLanguage } from "@/lib/i18n";

const labels = {
  pl: "Pilot robota Loona",
  en: "Loona robot pilot",
  de: "Steuerung für den Loona-Roboter",
};

export default function LoonaPage() {
  const { language } = useLanguage();
  const pilotLanguage = language === "pl" ? "pl" : "en";

  return (
    <iframe
      title={labels[language]}
      src={`/api/loona/pilot/?lang=${pilotLanguage}`}
      allow="microphone; fullscreen"
      className="block h-[calc(100dvh-8rem)] min-h-[36rem] w-full rounded-xl border border-white/10 bg-slate-950"
    />
  );
}
