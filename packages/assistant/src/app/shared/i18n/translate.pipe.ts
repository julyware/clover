import { Pipe, PipeTransform } from '@angular/core';
import { TranslationParams, TranslationService } from './translation.service';

@Pipe({
  name: 'translate',
  standalone: true,
  pure: true,
})
export class TranslatePipe implements PipeTransform {
  constructor(private readonly translations: TranslationService) {}

  // A numeric second arg or third revision arg invalidates this pure pipe after locale loads.
  transform(
    key: string,
    paramsOrRevision?: TranslationParams | number,
    _revision?: number,
  ): string {
    const params = typeof paramsOrRevision === 'number' ? undefined : paramsOrRevision;
    return this.translations.translate(key, params);
  }
}
