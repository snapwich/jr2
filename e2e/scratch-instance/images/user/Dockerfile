# The User Container of `attended` (ADR-0005): an image with no jr2 knowledge, whose uid is not the one of the Sandbox Image,
# so what the two share on /work, they share by the work group. A person's session comes through `jr2 workspace shell --user`.
FROM alpine:3.21
USER 1200:1200
CMD ["sleep", "infinity"]
