"use client"

import * as React from "react"
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from "lucide-react"
import { DayPicker } from "react-day-picker"

import { cn } from "@/lib/utils"
import { buttonVariants } from "@/components/ui/button"

export type CalendarProps = React.ComponentProps<typeof DayPicker>

const navigationButton = cn(
  buttonVariants({ variant: "outline" }),
  "absolute top-0 z-10 h-7 w-7 bg-transparent p-0 opacity-50 hover:opacity-100 aria-disabled:pointer-events-none aria-disabled:opacity-25"
)

const chevrons = {
  left: ChevronLeft,
  right: ChevronRight,
  up: ChevronUp,
  down: ChevronDown,
}

function Calendar({
  className,
  classNames,
  components,
  showOutsideDays = true,
  ...props
}: CalendarProps) {
  return (
    <DayPicker
      showOutsideDays={showOutsideDays}
      className={cn("p-3", className)}
      classNames={{
        months: "relative flex w-fit flex-col gap-4 sm:flex-row",
        month: "space-y-4",
        month_caption: "flex h-7 items-center justify-center",
        caption_label: "inline-flex items-center text-sm font-medium",
        dropdowns: "flex gap-2",
        dropdown_root: "relative focus-within:ring-2 focus-within:ring-ring",
        dropdown: "absolute inset-0 w-full cursor-pointer opacity-0",
        nav: "absolute inset-x-0 top-0",
        button_previous: cn(navigationButton, "start-1"),
        button_next: cn(navigationButton, "end-1"),
        month_grid: "w-full border-collapse",
        weekdays: "flex",
        weekday:
          "text-muted-foreground rounded-md w-9 font-normal text-[0.8rem]",
        week: "flex w-full mt-2",
        day: "relative h-9 w-9 rounded-md p-0 text-center text-sm focus-within:z-20",
        day_button: cn(
          buttonVariants({ variant: "ghost" }),
          "h-9 w-9 p-0 font-normal disabled:opacity-100"
        ),
        selected:
          "bg-primary text-primary-foreground [&>button:hover]:bg-inherit [&>button:hover]:text-inherit",
        range_middle:
          "aria-selected:rounded-none aria-selected:bg-accent aria-selected:text-accent-foreground",
        today: "[&:not([aria-selected])]:bg-accent [&:not([aria-selected])]:text-accent-foreground",
        outside:
          "text-muted-foreground aria-selected:bg-accent/50 aria-selected:text-muted-foreground",
        disabled: "text-muted-foreground opacity-50",
        hidden: "invisible",
        ...classNames,
      }}
      components={{
        Chevron: ({ orientation = "left", className, style }) => {
          const Icon = chevrons[orientation]
          return <Icon className={cn("h-4 w-4", className)} style={style} />
        },
        ...components,
      }}
      {...props}
    />
  )
}
Calendar.displayName = "Calendar"

export { Calendar }
