import { describe, expect, it } from "vitest";
import {
  claimOwnership,
  isDecidableCriterion,
  transferOwnership,
  validateAsk,
  validateReport,
  validateTask,
  type CrewAsk,
} from "@harness/core";

const ask: CrewAsk = {
  title: "选哪个 store",
  context: "两个方案都能满足验收，代价不同。",
  options: [
    { label: "SQLite", does: "单文件、无并发写" },
    { label: "JSONL", does: "零依赖、查询弱" },
  ],
  recommended: 0,
};

describe("crew task", () => {
  it("accepts a self-contained task and fills optional defaults", () => {
    const task = validateTask({
      goal: "把子代理报告结构统一到 crew Report",
      done_criteria: ["tests/crew.test.ts 全绿"],
    });
    expect(task.scope_out).toEqual([]);
    expect(task.context_files).toEqual([]);
    expect(task.model_hint).toBeUndefined();

    const full = validateTask({
      goal: "统一报告结构",
      done_criteria: ["`pnpm build` 退出码 0"],
      scope_out: ["不改 CLI"],
      context_files: ["packages/core/src/crew/types.ts"],
      model_hint: "small",
    });
    expect(full.scope_out).toEqual(["不改 CLI"]);
    expect(full.context_files).toEqual(["packages/core/src/crew/types.ts"]);
    expect(full.model_hint).toBe("small");
  });

  it("rejects a task without goal", () => {
    expect(() => validateTask({ goal: "  ", done_criteria: ["tests/crew.test.ts 全绿"] })).toThrowError(
      /goal is required/,
    );
    try {
      validateTask({ done_criteria: ["tests/crew.test.ts 全绿"] });
    } catch (error) {
      expect(error).toMatchObject({ code: "crew_task_missing_goal" });
    }
  });

  it("rejects a task without done_criteria", () => {
    try {
      validateTask({ goal: "做点什么" });
    } catch (error) {
      expect(error).toMatchObject({ code: "crew_task_missing_criteria" });
      return;
    }
    throw new Error("expected validateTask to throw");
  });

  it("rejects criteria that cannot be decided", () => {
    for (const criterion of ["修好 bug", "优化性能", "完成任务", "代码质量提升"]) {
      expect(isDecidableCriterion(criterion)).toBe(false);
      try {
        validateTask({ goal: "改点东西", done_criteria: [criterion] });
        throw new Error(`expected "${criterion}" to be rejected`);
      } catch (error) {
        expect(error).toMatchObject({ code: "crew_task_vague_criterion" });
      }
    }
  });

  it("accepts criteria that name an observable target and a condition", () => {
    const criteria = [
      "tests/foo.test.ts 全绿",
      "`pnpm build` 退出码 0",
      "GET /health 返回 200",
      "README 里包含 crew-protocol 链接",
      "错误率 < 1%",
    ];
    for (const criterion of criteria) {
      expect(isDecidableCriterion(criterion), criterion).toBe(true);
    }
    expect(() => validateTask({ goal: "验收", done_criteria: criteria })).not.toThrow();
  });
});

describe("crew report", () => {
  it("requires conclusion, artifacts, needs_parent and cost", () => {
    const valid = {
      conclusion: "子代理已完成",
      artifacts: [{ path: "packages/core/src/crew/types.ts", kind: "source", bytes: 2048 }],
      needs_parent: [],
      cost: { tokens: 160, tokensByKind: { input: 120, output: 40, cached: 0 } },
    };
    expect(validateReport(valid).conclusion).toBe("子代理已完成");

    const { cost: _cost, ...withoutCost } = valid;
    try {
      validateReport(withoutCost);
    } catch (error) {
      expect(error).toMatchObject({ code: "crew_report_invalid" });
      return;
    }
    throw new Error("expected validateReport to throw");
  });

  it("rejects a question buried in conclusion or needs_parent", () => {
    const base = {
      conclusion: "实现完成",
      artifacts: [],
      needs_parent: [],
      cost: { tokens: 0, tokensByKind: { input: 0, output: 0, cached: 0 } },
    };
    try {
      validateReport({ ...base, conclusion: "该用 SQLite 还是 JSONL？" });
      throw new Error("expected a buried ask to be rejected");
    } catch (error) {
      expect(error).toMatchObject({ code: "crew_report_buried_ask" });
    }

    try {
      validateReport({ ...base, needs_parent: ["要不要顺手改 CLI？"] });
      throw new Error("expected a buried ask in needs_parent to be rejected");
    } catch (error) {
      expect(error).toMatchObject({ code: "crew_report_buried_ask" });
    }

    const reported = validateReport({ ...base, asks: [ask] });
    expect(reported.asks).toHaveLength(1);
    expect(reported.asks[0]?.recommended).toBe(0);
  });
});

describe("crew ask", () => {
  it("requires a recommendation when there are several options", () => {
    const { recommended: _recommended, ...withoutRecommended } = ask;
    try {
      validateAsk(withoutRecommended);
    } catch (error) {
      expect(error).toMatchObject({ code: "crew_ask_missing_recommended" });
      return;
    }
    throw new Error("expected validateAsk to throw");
  });

  it("rejects an out-of-range recommendation and duplicate labels", () => {
    try {
      validateAsk({ ...ask, recommended: 5 });
    } catch (error) {
      expect(error).toMatchObject({ code: "crew_ask_invalid_recommended" });
    }

    const duplicated: CrewAsk = {
      ...ask,
      options: [{ label: "A" }, { label: "A" }],
      recommended: 0,
    };
    try {
      validateAsk(duplicated);
    } catch (error) {
      expect(error).toMatchObject({ code: "crew_ask_invalid" });
      return;
    }
    throw new Error("expected validateAsk to throw");
  });
});

describe("crew ownership", () => {
  it("lets the first claimant own the unit and rejects a second writer", () => {
    const empty = { unitId: "unit-1" };
    const owned = claimOwnership(empty, "crew-a");
    expect(owned.owner).toBe("crew-a");
    expect(claimOwnership(owned, "crew-a")).toBe(owned);

    try {
      claimOwnership(owned, "crew-b");
    } catch (error) {
      expect(error).toMatchObject({ code: "crew_owner_conflict" });
      return;
    }
    throw new Error("expected claimOwnership to throw");
  });

  it("only the current owner can transfer, and the target must not be empty", () => {
    const owned = { unitId: "unit-1", owner: "crew-a" };
    try {
      transferOwnership({ state: owned, from: "crew-b", to: "crew-c" });
    } catch (error) {
      expect(error).toMatchObject({ code: "crew_owner_conflict" });
    }

    try {
      transferOwnership({ state: owned, from: "crew-a", to: "  " });
    } catch (error) {
      expect(error).toMatchObject({ code: "crew_owner_invalid" });
    }

    expect(transferOwnership({ state: owned, from: "crew-a", to: "crew-c" }).owner).toBe("crew-c");
    try {
      transferOwnership({ state: { unitId: "unit-2" }, from: "crew-a", to: "crew-c" });
    } catch (error) {
      expect(error).toMatchObject({ code: "crew_owner_conflict" });
    }
  });
});
