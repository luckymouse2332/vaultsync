FROM rust:1-slim-bookworm AS build
WORKDIR /src
COPY Cargo.* ./
COPY apps/server apps/server
RUN cargo build --locked --release
FROM debian:bookworm-slim
RUN mkdir /data && chown 10001:10001 /data
COPY --from=build /src/target/release/vaultsync /usr/local/bin/
ENV VAULTSYNC_DB=/data/store.sqlite VAULTSYNC_ADDR=0.0.0.0:8787
USER 10001:10001
EXPOSE 8787
ENTRYPOINT ["vaultsync"]
