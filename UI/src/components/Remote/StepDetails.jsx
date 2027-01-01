import { Box, Stack, Typography } from "@mui/material";
import { stepDescription } from "./profile.js";

export function StepDetails({ step }) {
  return <Box sx={{ minWidth: 0, overflowWrap: "anywhere" }}>
    <Typography fontSize={13}>{stepDescription(step)}</Typography>
    {step.service && <Typography fontSize={12} color="text.secondary">
      {[step.service, step.characteristic, step.descriptor].filter(Boolean).join(" / ")}
    </Typography>}
    {step.value !== undefined && <Typography fontSize={12} color="text.secondary">
      {step.op === "write" ? "Write" : "Expected"} · {step.value || "empty"}
    </Typography>}
    {step.op !== "delay" && step.ms && <Typography fontSize={12} color="text.secondary">
      Timeout · {step.ms} ms
    </Typography>}
  </Box>;
}

export function ProfileSteps({ profile }) {
  return <Stack gap={1} sx={{ mt: 1 }}>
    {[["Connection setup", profile.setup], ["Action", profile.steps]].map(([label, steps]) =>
      <Stack key={label} gap={1}>
        <Typography fontSize={14} color="primary">{label} · {steps.length}</Typography>
        {steps.map((step, index) => <Stack key={index} direction="row" gap={1}>
          <Typography fontSize={13} color="text.secondary">{index + 1}.</Typography>
          <StepDetails step={step} />
        </Stack>)}
      </Stack>)}
  </Stack>;
}
