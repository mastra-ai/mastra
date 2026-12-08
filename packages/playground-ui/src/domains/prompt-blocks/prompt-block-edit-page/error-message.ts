/** The text to show for a failed action. */
export const errorMessage = (error: unknown) => (error instanceof Error ? error.message : 'Unknown error');
