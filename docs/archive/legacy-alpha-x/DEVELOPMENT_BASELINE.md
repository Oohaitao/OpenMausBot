> **历史参考**　这里保留旧集成关系。个人助手只有 OpenMausBot 一个运行宿主，旧项目不参与新任务编排。 当前开发以[统一重构开发文档](../AI_NATIVE_PERSONAL_INVESTMENT_AND_LIFE.md)为准。

# Alpha-X / OpenMausBot / X-Brain / GBrain integration development baseline

Effective 2026-11-30. The source of truth for OpenMausBot integration development is the user's repository [Oohaitao/OpenMausBot](https://github.com/Oohaitao/OpenMausBot), branch `main`. The original repository [milind-soni/OpenMausBot](https://github.com/milind-soni/OpenMausBot) remains upstream only.

| Git role | URL |
| --- | --- |
| origin (development and integration commits) | https://github.com/Oohaitao/OpenMausBot.git |
| upstream (upstream synchronization) | https://github.com/milind-soni/OpenMausBot.git |

Verified common main commit at the initial upstream synchronization: `8eb147a79282c8282f10f4a7f33fc50c7ecae7dc`. This is a historical sync anchor, not a permanent checkout pin. Fetch and inspect the newest fork main before starting each development task. Retain existing local changes; use an isolated development checkout. Do not push integration work upstream or treat a fetch as a deployment.

## Integration priority

P0-13 / AXB-00 is the first unfinished integration work package. Extend the existing OpenMausBot runtime with a professional structured task protocol; preserve the ordinary Bot API. Reuse existing model drivers and task facilities, explicitly account for real provider capacity and output budgets, return actual model/usage receipts when supported, and route typed Alpha-X business tool actions to Alpha-X. GBrain retains shared research knowledge; X-Brain coordinates cross-system work. Prefer a simple personal-system implementation and verify with real non-live-trading research before production rollout.

- [X-Brain integration plan](https://github.com/Oohaitao/X-Brain/blob/main/docs/ALPHA_X_OPENMAUSBOT_XBRAIN_GBRAIN_FUSION_20261130.md)
- [Alpha-X integration plan](https://github.com/Oohaitao/Alpha-X/blob/main/doc/ALPHA_X_OPENMAUSBOT_XBRAIN_GBRAIN_FUSION_20261130.md)
- [P0-13 tracking issue](https://github.com/Oohaitao/X-Brain/issues/38)

Original upstream release badges, installation packages, credits and historical evidence retain their original URLs. These are not integration development targets. No production deployment is implied by this document.
