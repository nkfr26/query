import { useLocation } from "@tanstack/react-router";

import { parsePath } from "./i18n.ts";

export function useLocale() {
  return useLocation({
    select: ({ pathname }) => {
      return parsePath(pathname).locale;
    },
  });
}
