export const parseDuration = (duration: string): number => {
  const regex = /(\d+)(\D+)/g;
  let matches: RegExpExecArray | null;
  let totalSeconds = 0;
  let lastIndex = 0;

  do {
    matches = regex.exec(duration);
    if (matches?.[1] && matches[2]) {
      const value = Number(matches[1]);
      const unit = matches[2];

      switch (unit) {
        case 'd':
          totalSeconds += value * 60 * 60 * 24;
          break;
        case 'h':
          totalSeconds += value * 60 * 60;
          break;
        case 'm':
          totalSeconds += value * 60;
          break;
        case 's':
          totalSeconds += value;
          break;
        default:
          throw new Error(`Invalid unit: ${unit}`);
      }
      lastIndex = regex.lastIndex;
    }
  } while (matches !== null);

  if (lastIndex !== duration.length) {
    throw new Error(`Invalid format: ${duration}`);
  }

  return totalSeconds;
};
