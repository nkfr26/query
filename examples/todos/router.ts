interface NavigateOptions {
  to: string;
  params: Record<string, string>;
}

export const navigations: NavigateOptions[] = [];

export function useNavigate(): (navigation: NavigateOptions) => void {
  return (navigation) => {
    navigations.push(navigation);
  };
}
