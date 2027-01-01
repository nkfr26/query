import { figureTexts } from "./figures.ts";
import { useLocale } from "./use-locale.ts";

export function useFigureTexts() {
  return figureTexts[useLocale()];
}
