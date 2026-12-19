import Reactory from '@reactorynet/reactory-core';
import { roles } from '@reactory/server-core/authentication/decorators';
import { resolver, query, mutation } from '@reactory/server-core/models/graphql/decorators/resolver';
import { GoogleSlideLayout } from '../../types/slides.types';

@resolver
class SlidesResolver {
  resolver: any;

  private getService(context: Reactory.Server.IReactoryContext) {
    const svc = context.getService('google.SlidesService@1.0.0') as any;
    if (!svc) throw new Error('Slides Service not available');
    return svc;
  }

  @roles(['USER'], 'args.context')
  @query('googlePresentation')
  async getPresentation(
    _obj: any,
    params: { presentationId: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    return this.getService(context).getPresentationOutline(String(context.user._id), params.presentationId);
  }

  @roles(['USER'], 'args.context')
  @mutation('googlePresentationCreate')
  async createPresentation(
    _obj: any,
    params: { title: string; folderId?: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    return this.getService(context).createPresentation(String(context.user._id), params.title, {
      folderId: params.folderId || undefined,
    });
  }

  @roles(['USER'], 'args.context')
  @mutation('googleSlideAdd')
  async addSlide(
    _obj: any,
    params: {
      presentationId: string;
      layout?: GoogleSlideLayout;
      insertionIndex?: number;
      title?: string;
      body?: string;
      notes?: string;
    },
    context: Reactory.Server.IReactoryContext,
  ) {
    const { presentationId, layout, insertionIndex, title, body, notes } = params;
    return this.getService(context).addSlide(String(context.user._id), presentationId, {
      layout: layout ?? undefined,
      insertionIndex: insertionIndex ?? undefined,
      title: title ?? undefined,
      body: body ?? undefined,
      notes: notes ?? undefined,
    });
  }

  @roles(['USER'], 'args.context')
  @mutation('googlePresentationReplaceText')
  async replaceText(
    _obj: any,
    params: {
      presentationId: string;
      findText: string;
      replaceText: string;
      matchCase?: boolean;
      slideIds?: string[];
    },
    context: Reactory.Server.IReactoryContext,
  ) {
    return this.getService(context).replaceText(
      String(context.user._id),
      params.presentationId,
      params.findText,
      params.replaceText,
      { matchCase: params.matchCase === true, slideIds: params.slideIds ?? undefined },
    );
  }

  @roles(['USER'], 'args.context')
  @mutation('googleSlideDelete')
  async deleteSlide(
    _obj: any,
    params: { presentationId: string; slideId: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    await this.getService(context).deleteSlide(String(context.user._id), params.presentationId, params.slideId);
    return true;
  }
}

export default SlidesResolver;
