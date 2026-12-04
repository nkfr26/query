export const toasts: string[] = [];

export const toast = {
  error: (message: string): void => {
    toasts.push(message);
  },
};
