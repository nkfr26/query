const cellStyle = "rounded-sm border px-1 py-1.5 sm:px-2 text-center";

export const confirmedStyle = `${cellStyle} border-confirmed bg-confirmed-soft text-confirmed-text font-semibold`;
export const predictedStyle = `${cellStyle} border-dashed border-predicted bg-predicted-soft text-predicted-text font-semibold`;
export const fetchingStyle = `${cellStyle} bg-fd-muted text-fd-muted-foreground font-semibold`;
export const emptyStyle = `${cellStyle} border-dashed text-fd-muted-foreground`;
