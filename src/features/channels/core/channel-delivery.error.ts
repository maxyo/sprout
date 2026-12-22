export class ChannelDeliveryError extends Error {
    public constructor(
        message: string,
        public readonly permanent: boolean,
        public readonly cause?: unknown,
    ) {
        super(message);
        this.name = ChannelDeliveryError.name;
    }
}
