"use client";

import { useLanguage } from "@/lib/i18n";

const labels = {
  pl: "Otwórz Web Pilot",
  en: "Open Web Pilot",
  de: "Web-Pilot öffnen",
};

export default function LoonaPage() {
  const { language } = useLanguage();
  const pilotLanguage = language === "pl" ? "pl" : "en";

  return (
    <section className="card-shell p-6">
      <h1 className="mb-4 text-2xl font-semibold">Loona</h1>
      <a className="inline-flex rounded-lg bg-sky-700 px-4 py-2 font-medium text-white hover:bg-sky-600"
         href={`/api/loona/pilot/?lang=${pilotLanguage}`}>
        {labels[language]}
      </a>
    </section>
  );
}
