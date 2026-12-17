# VideoGenEngine Vision

The product compass for contributors and coding agents. Read it before proposing a feature, a scope change, or an architectural change.

## The Problem

Producing consistent AI and 3D video, from idea to finished piece, spans image and video generation, 3D scene staging, voice, audio mixing, subtitles, and multi-platform publishing. These steps are usually scattered across manual tools, hard to reproduce, and locked to a single costly AI vendor.

## Why Now

Video, image, neural voice, and automated 3D technologies change month by month. Creators and developers need a neutral orchestration layer that lets them swap technologies without rebuilding their production process.

## The Core Solution

An **open-source headless video automation engine** built on **Storyboard-as-Code** and a **Provider-Agnostic** design. One standardized storyboard specification drives the whole chain: media generation, 3D previz, voice, audio and video post-production, and publishing. Models and providers, local or cloud, can be swapped freely while results stay reproducible end to end.

## Who It Is For

- **The wider open-source community:** developers, indie creators, automation engineers, and automated video teams who need an engine core that is easy to install, easy to extend, and free of vendor lock-in.
- **External consumers:** media channels and studio applications that live outside this repository and drive the engine through their own separate storyboards and configuration.

## What Success Looks Like

- A **trustworthy open-source product**: a lightweight install, and documentation and examples clear enough that a newcomer can produce a first video without hands-on help.
- Stable batch production with reproducible results, where a new provider is easy to adopt when the AI market shifts.

## Invariants

1. **100% Pure Headless:** the core is driven by commands, configuration, and storyboards.
2. **Provider-Agnostic:** no model or vendor is a structural dependency of the pipeline.
3. **Zero-Leak:** private data and channel configuration are never mixed into the open-source code.

## Non-Goals

- No embedded frontend or dashboard UI in the core repository.
- No channel names, personal scripts, Channel IDs, secrets, or personally identifiable information in the public repository.
- No turning the open-source core into a closed-source SaaS that takes away users' independence.
