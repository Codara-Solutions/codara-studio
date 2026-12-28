import { shiftDay, DAY_PATTERN } from "@shared/usage-day";

function Arrow({ back }: { back?: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={back ? "M8.5 3 4.5 7l4 4" : "m5.5 3 4 4-4 4"} />
    </svg>
  );
}

/** Which day the Usage page shows, and the way back to the range. */
export default function DayPicker({ day, today, earliest, rangeLabel, onPick, onBack }: {
  day: string;
  today: string;
  earliest: string;
  rangeLabel: string;
  onPick: (day: string) => void;
  onBack: () => void;
}) {
  return (
    <div className="usage-day-picker" data-usage-day-picker>
      <button type="button" className="spark-icon-btn" aria-label="Previous day" title="Previous day"
        disabled={day <= earliest} onClick={() => onPick(shiftDay(day, -1))}><Arrow back /></button>
      <input
        type="date"
        aria-label="Day to show"
        value={day}
        min={earliest}
        max={today}
        onChange={(event) => {
          // Empty or half typed: the day on screen stays.
          const picked = event.target.value;
          if (DAY_PATTERN.test(picked) && picked >= earliest && picked <= today) onPick(picked);
        }}
      />
      <button type="button" className="spark-icon-btn" aria-label="Next day" title="Next day"
        disabled={day >= today} onClick={() => onPick(shiftDay(day, 1))}><Arrow /></button>
      <button type="button" className="usage-day-back" onClick={onBack}>Back to {rangeLabel}</button>
    </div>
  );
}
