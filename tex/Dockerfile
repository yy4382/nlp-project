FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
       latexmk texlive-xetex texlive-latex-extra texlive-science \
       texlive-lang-chinese fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*
