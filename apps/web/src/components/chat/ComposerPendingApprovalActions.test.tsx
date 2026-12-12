import { ApprovalRequestId } from "@cafecode/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";

it.each([true, false])("renders supported approval actions (session approval: %s)", (supported) => {
  const markup = renderToStaticMarkup(
    <ComposerPendingApprovalActions
      requestId={ApprovalRequestId.make("request-1")}
      isResponding={false}
      supportsSessionApproval={supported}
      onRespondToApproval={vi.fn()}
    />,
  );

  expect(markup.includes("Always allow this session")).toBe(supported);
  expect(markup).toContain("Approve once");
  expect(markup).toContain("Decline");
  expect(markup).toContain("Cancel turn");
});
