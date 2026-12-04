interface Navigation {
  to: string;
  params: Record<string, string>;
}

export const navigations: Navigation[] = [];

export function useNavigate(): (navigation: Navigation) => void {
  return (navigation) => {
    navigations.push(navigation);
  };
}
