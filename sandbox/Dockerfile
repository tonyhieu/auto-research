# Compute sandbox for agent-written Python. Run with --network none (see src/sandbox.ts).
# Holds no data: datasets are built into data/<name>/ and mounted read-only per topic (see datasets/).
FROM python:3.12.13-slim@sha256:401f6e1a67dad31a1bd78e9ad22d0ee0a3b52154e6bd30e90be696bb6a3d7461
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir -r /tmp/requirements.txt && mkdir /data
# Check helpers for derivation findings' proof.check scripts (`import archeck`).
COPY archeck.py /opt/archeck/archeck.py
ENV PYTHONPATH=/opt/archeck
RUN useradd -m -u 10001 agent
USER agent
WORKDIR /work
