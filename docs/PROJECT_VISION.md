# TraceDesk 愿景｜在不断创造的过程中，我自己能够成长为什么样的人？

[首页与使用说明](../README.md) · [系统设计](design.md) · [长期记忆](PROJECT_MEMORY.md) · [当前状态](CURRENT_HANDOFF.md) · [共同愿景](#shared-vision)

**当 AI 能够替我完成越来越多的工作时，我怎样才能确保自己也在变得越来越强大？**

我可以把大量实现交给 AI，甚至今天就开始做一件原以为要再学几年才敢动手的事。关掉对话，代码会留在 Git 里。可下一次遇到一个陌生问题，我能不能比从前更早看出哪里值得怀疑，亲手设计一个实验，并对自己的判断负责？

我希望 TraceDesk 成为一款面向 AI 时代的本地优先个人工程工作台。它帮助创造者持续理解自己构建的复杂系统，将一次次研发经历转化为可以长期积累、独立检验和跨领域迁移的能力。**无论使用哪一个 AI，经历多少次项目迭代，创造者始终拥有对自己作品的理解权、判断权和选择权。**

<a id="memories"></a>

## 什么值得留到下一个项目

**工程记忆，留住当时的选择。** 代码告诉我最后采用了什么。我还想知道，另一种方案当时卡在哪里。当关联的源码或文档在后续迭代中发生变化时，系统应自动提醒「建议重审」，但完整保留当年的理由、被放弃的替代方案与前提约束。条件变了，人可以重新选择。

**实验记忆，留住改变判断的机会。** 同一个案例，先失败后成功。两个结果都值得并排保存。下一位接手者能追到当时的命令、提交、日志摘录与结论，不会因为后来的一次通过而抹掉曾经推翻假设的反例。

**交接可延续性，不依赖原聊天记录。** 换一个没看过原对话的人（或新的 AI 会话），也能直接拿到当前分支与未提交变更、近期快照差异、进行中与阻塞任务、待重审决策和未解决反证，迅速接手并独立做出下一版。

## 每条重要工程判断都应经得起四个追问

1. **为什么成立？** 从架构决定回到需求、约束、曾经放弃的替代方案与依据。
2. **什么变化会影响它？** 绑定具体的代码与文档路径，文件变动时及时高亮重审，不把旧判断静默套用到新改动。
3. **怎样推翻它？** 保留失败反证与验证运行上下文，区分真正的修复与未覆盖的边界。
4. **下一次可以沿用什么？** 用结构化交接简报和版本化快照把有效背景带到下一轮研发。

## 三个项目的长期定位

- **[Genesis](https://github.com/bliss-fox/Genesis)**：定义工程世界与领域行为正确性。
- **[ReplayDelta](https://github.com/bliss-fox/ReplayDelta)**：解释两次运行在何处分叉及输入顺序影响。
- **TraceDesk**：面向任意本地仓库的通用工程工作台，跟踪文档与 Git 变化、维护工程决策重审闭环、保留失败反证并输出可交接简报。三者均保持独立可用。

我希望一个人的创造时间越来越多。如果每天都要维护繁琐的仪式与手工台账，工具本身就会消耗创造的自由。新的功能、提醒和记录，只有帮人找回了值得重审的决定、想出了更好的问题，或者节省了反复追查的时间，才值得留下。

<a id="shared-vision"></a>

## 共同愿景 · 让更多人拥有创造的自由

> **我希望探索人工智能时代，一个人的创造力究竟能够抵达怎样的边界。**
>
> 为此，我尝试构建能够自由创造的工程世界，能够理解复杂行为的实验工具，以及能够陪伴创造者持续成长的研发环境。
>
> 我希望人能够凭借好奇心进入陌生的领域，借助科学理解世界，通过工程改变世界，并在这一过程中不断拓展自己的知识、判断力与想象力。
>
> 我希望自己创造的每一个工具，都能够帮助人提出更大胆的问题，尝试更复杂的想法，拥有更多面对未知的勇气。
>
> **最终，我希望自己能够创造出那些让别人也成为创造者的工具。**

<details>
<summary>Our shared vision · The freedom to create</summary>

**I want to find out how far one person’s creativity can reach in the age of AI.**

I’m building a world where people can invent freely, tools for experiments that make complex behavior intelligible, and a workspace where engineers can grow with every project.

I want people to follow their curiosity into unfamiliar fields, use science to understand the world and engineering to change it, and expand their knowledge, judgment and imagination along the way.

I hope every tool I build helps someone ask a bolder question, try a more ambitious idea and find the courage to venture further into the unknown.

**Ultimately, I want to make tools that help other people become creators too.**

</details>
