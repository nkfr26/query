import { useI18n } from "fumadocs-ui/contexts/i18n";

import { figureTexts } from "./figures.ts";

export function useFigureTexts() {
  const { locale } = useI18n();

  return locale === "ja" ? figureTexts.ja : figureTexts.en;
}
