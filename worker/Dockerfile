# syntax=docker/dockerfile:1
# --- build stage -------------------------------------------------------------
FROM golang:1.23-alpine AS build
WORKDIR /src

COPY go.mod go.sum ./
RUN go mod download

COPY . .
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/dispatcher ./cmd/dispatcher \
 && CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/worker ./cmd/worker

# --- runtime stage -----------------------------------------------------------
# distroless static includes CA certificates (needed for https:// webhook
# targets) and runs as a non-root user.
FROM gcr.io/distroless/static-debian12:nonroot
WORKDIR /app
COPY --from=build /out/dispatcher /app/dispatcher
COPY --from=build /out/worker /app/worker
USER nonroot:nonroot
# Compose overrides `command` with /app/dispatcher for the dispatcher service.
CMD ["/app/worker"]
