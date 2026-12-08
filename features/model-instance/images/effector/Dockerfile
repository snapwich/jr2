# The @model tier's image of a Command pod, the @kind tier's twin (ADR-0068): what a `workspace()`
# names as `effector: { image }`. A credentialed command of that Workspace runs in a Command pod of
# this image. No push runs here: a push runs in the `effector` container of the Custodian pod, whose
# Kit image holds git and ssh. Zero jr2 knowledge, like a user's: an init container copies the guest
# agent in, and it is the first process of the container. The build context is THIS directory
# (ADR-0037).
#
# MUSL on purpose: the guest agent is a static binary, so the image owes it no libc.
FROM alpine:3.21

RUN apk add --no-cache git openssh-client-default openssh-keygen

# ssh exits ("No user exists for uid 1000") when the uid it runs as has no passwd entry, so the
# image names one for the fallback uid, as most base images do for theirs (node's `node`).
RUN adduser -D -u 1000 -h /home/effector effector

# No USER: ADR-0037's fallback seat, uid 1000, as the tier's Sandbox Image runs.
