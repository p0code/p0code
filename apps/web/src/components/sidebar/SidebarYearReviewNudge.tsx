import { T, useGT, Var } from "gt-react";
import * as Schema from "effect/Schema";
import { CalendarRangeIcon, XIcon } from "lucide-react";
import { memo } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useSidebarMobile } from "../ui/sidebar";
import { Button } from "../ui/button";
import { openYearReview, yearReviewNudgeKey } from "../yearReview/yearReviewStore";

/** December only, until it is dismissed or the story is opened. Cmd-K opens it any time. */
export const SidebarYearReviewNudge = memo(function SidebarYearReviewNudge() {
  const gt = useGT();
  const now = new Date(Date.parse(`${useNowMinute()}:00Z`));
  const year = now.getFullYear();
  const [dismissed, setDismissed] = useLocalStorage(
    yearReviewNudgeKey(year),
    false,
    Schema.Boolean,
  );
  const { isMobile, setOpenMobile } = useSidebarMobile();
  if (now.getMonth() !== 11 || dismissed) return null;
  return (
    <div className="group/year-review-nudge relative mx-(--sidebar-row-content-inset) shrink-0">
      <Button
        variant="outline"
        size="xs-multiline"
        className="w-full items-start justify-start text-left"
        onClick={() => {
          if (isMobile) setOpenMobile(false);
          openYearReview(null);
        }}
      >
        <CalendarRangeIcon className="mt-px text-primary" />
        <span className="mr-5 min-w-0">
          <T>
            Your <Var>{year}</Var> in p0code is ready
          </T>
        </span>
      </Button>
      <span className="absolute top-1 right-1 flex opacity-0 transition-opacity focus-within:opacity-100 group-hover/year-review-nudge:opacity-100 pointer-coarse:opacity-100">
        <Button
          variant="ghost"
          size="icon-tiny"
          aria-label={gt`Dismiss notice`}
          onClick={() => setDismissed(true)}
        >
          <XIcon className="size-3" />
        </Button>
      </span>
    </div>
  );
});
