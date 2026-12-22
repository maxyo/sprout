# Eval GitLab stub CA

This test-only CA signs a short-lived leaf certificate for the Docker bridge
gateway used by the eval GitLab stub. The private key is intentionally public
test material and must never be trusted by a production image.
