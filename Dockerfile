# syntax=docker/dockerfile:1
FROM golang:1.24-alpine AS builder
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
COPY web ./web
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/crowd-lightstick ./cmd/server

FROM alpine:3.21
RUN apk add --no-cache ca-certificates && addgroup -S app && adduser -S -G app app
COPY --from=builder /out/crowd-lightstick /usr/local/bin/crowd-lightstick
USER app
ENV PORT=10000
EXPOSE 10000
ENTRYPOINT ["/usr/local/bin/crowd-lightstick"]
