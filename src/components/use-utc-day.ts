"use client";

import { useEffect, useState } from "react";
import { DAY_MS, dayFromTimestamp } from "../../convex/lib";

export function useUtcDay() {
  const [day, setDay] = useState(() => dayFromTimestamp(Date.now()));
  useEffect(() => {
    let midnight: number;
    function refreshDay() {
      window.clearTimeout(midnight);
      const now = Date.now();
      setDay(dayFromTimestamp(now));
      midnight = window.setTimeout(refreshDay, DAY_MS - (now % DAY_MS));
    }
    refreshDay();
    window.addEventListener("focus", refreshDay);
    return () => {
      window.clearTimeout(midnight);
      window.removeEventListener("focus", refreshDay);
    };
  }, []);
  return day;
}
